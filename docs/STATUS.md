# Renoblock 实时项目看板（唯一活状态 · 严控 <= 80 行）

- **当前阶段**：**Step 3 与 `D-16` 亲眼看图复盘定稿完成**，进入 **Step 3.5 工具与锁实测校准（Phase A 独立盲测诊断 → Phase B 升级锁与两翼工具）**，通关后无缝接 **Step 4**
- **代码与协议状态**：**`GPL-3.0`**；`packages/contracts`（250 行冻结）、`packages/io`、`packages/core`（三色锁+2-hop `updateShape`+4 项生存检+5 层原语+黄金脚本）、`packages/render` 四包全绿，**`24/24` 单测通过**
- **最后更新**：2026-12-17

## 并行目录占用锁（动手前先登记，完工必释放）

| 会话 / Worker | 独占目录或文件 | 任务简述 | 状态 |
|---|---|---|---|
| *(当前无进行中的并行写入任务)* | — | — | 空闲 |

## 最近 5 项已完成里程碑

1. **[2026-12-17] Step 3 核心大脑、Layer 0.5 黄金脚本与首次里程碑只读盲审通关**：落地 `packages/core` 红/黄/绿三色拓扑锁（含 48 种 1.21.11 挂画、Mod 防火墙、农田/水源/`waterlogged`、顶挂拉杆/告示牌附着）、硬夹断 2-hop `updateShape`（含 `canTakeShape` 与 `fence_gate` 轴向连接）、4 项刚需生存检 + 创造空腔通行豁免 + 单向防低估 `Recycle-First` 施工单、5 层 `RenoblockScriptContext`（`recladAndExtendRoof` 区分楼梯/半砖、`replace_matching`、可选安全补灯、`materialize()` 与试退复核）；完成 `B4`（32 行）/`B6`（31 行）黄金脚本视觉对比（0 回归、单退屋顶 0 回归、就地回收省料）及 `B8`/`B6` 三色锁叠加可视化；首次只读盲审抓出的 10 项实质 Bug 全部当场修清并补齐单测（`24/24`）。
2. **[2026-12-16] Step 2 渲染管线、原版现下抽壳、高清无衬线布局与 `tRNS` 修复通关**：实现 `packages/render`（Mojang/BMCLAPI 现下 `1.21.11` 1.84 MB 缓存立删 Jar、4-bit 调色板与 `tRNS` 透明键无损解码修复草方块泥土黑边、`>35%` 透明剔除且机械功能块优先的 `96×96` 最近邻对比图、`1944×1548` 矢量无衬线诊断卡与零重叠 `cutY` 切片、`moving_piston` 渲染）。
3. **[2026-12-16] Step 1 冻结契约、1.21.11 物理快照、`.litematic` v7 读写与真 JSON 回归通关**：冻结 `packages/contracts`（250 行）；离线打包 `mcmeta` + 235 KB `net.minestom:data:1.21.11-rv2` 物理快照；`.litematic` v7 读写修复负尺寸 `1.21.5+ block_pos` 与挂画 2D 朝向；真实自动骨架盲测回归 `19.5/20`。
4. **[2026-12-16] `D-15` 开工前压力测试与三路调研校准定稿**：由独立 `Neon XHigh` 审查 + 3 路 `Hydrogen XHigh` 调研校准收口并落盘。
5. **[2026-12-16] 战略校准（`D-14`）、转 GPL-3.0 与新工作区迁移**：确立双支柱北极星并同步 `THIRD_PARTY_NOTICES.md`。

## 当前唯一焦点与无缝开工指引

- **下一步焦点（先实测诊断、再升级工具与锁、再进 Step 4）**：
  1. **Phase A（两项独立盲测诊断，严防多变量混淆）**：搭带 `diag_trace.jsonl` 自动埋点的轻量沙盒执行器；① **诊断 B**（`B4`×2 + `B8`×1 `hydrogen-xhigh` 纯盲做 → 拆盲盒访谈，抓红锁斑点与漏变体/穿顶）；② **诊断 A**（待用户提供粗糙问题老房，强/弱模型各 2 遍走“零工具污染写预想给用户审 → 造初版 → 愿景对照成品落差反馈”）；
  2. **Phase B（按实测证据升级 `packages/core`）**：落 🟠 `RESKIN_SOLID_ONLY` 四档锁 + 选区配色翼（`pat.family` / `mask.colorNear` + `jitter` / `connectedFrom` / `belowRoof`）+ 空间改建塑形翼（`ctx.expandBounds` / `move,stack,clone` / 外凸柱框·门廊·屋顶塑形·开窗 + 15 行 `bezier3D`/`catenary` 坐标采样器），用粗糙房与 `B4`/`B8` 复测过关；
  3. **Phase C（正式进入 Step 4）**：`packages/runner`（`pi-ai` 短码预检 / `03` 读图闸门 / `runs/` 黑匣子与 `replay`）+ Java 21 无头 GameTest 200-tick 仿真 + 索取外部封存 `建筑5` 完成防白卷双面盲选。

## 非紧急优化备忘（Parking Lot · 不打断当前主线）

- **v0.1a 3D 交互台新增小巧思（`D-16` · 绝不提前拖入 M0）**：统一 **`ZoneIntentRule[]`**（3D/2D 框选区域或点选聚簇一键贴预设：**3 档翻新强度 `reskin / light_remodel / deep_rebuild`**、**保护现实地标 `strict / tweakable`** [默认软提示、仅显式标注后走硬锁、与 `allowMove`/`allowTerrainEdit` 冲突自动降级为 `tweakable` 并提醒、免责注明依赖模型能力、零侵入现有探索管线]、可选 `allowMove` / `allowTerrainEdit`）。
- **首次盲审留存的轻量加固（v0.1a 顺手补齐）**：`resource-pack.ts` `.zip` 64 MiB 熔断 + 顶层目录剥离 + 大小写无关 `assets/`；`vanilla-assets.ts` Windows 防毒重试改名；`webgl-host.ts` 补探 `%ProgramFiles%`/`%LOCALAPPDATA%` Chrome；`computeBlockLight3D` 15→1 桶队列；`locks.ts` 补村民交易格 `y+1` 活板门/工作站锁；`script-ctx.ts` 补 `withWallFrame`、`draftRef?` 及外扩后 BOM 坐标对齐。
- **v0.1a/v0.1b 独占小功能**：3D 夜景暖光 + MiniHUD 暗点红框、自动楼层切片/揭屋顶、`gl.SCISSOR_TEST` 拉帘对比、零拆毁 15 分钟快捷包、`RenovationSwatch` 吸管。
- **v0.2（Pillar B & 跨端扩展）**：多核流式 `.mca`/`.mcc`（相对地表 `DTM` 多高度层扫描）+ 2D 语义/红石 X-Ray + `RBush` + 保魂双轨大城美学闭环 + 多 Agent 4 原语 + Rust 基岩外包 CLI + 外部 Showcase。
- 本地测试集补充：`temp/存档或建筑/The House`（64 栋 15×15 超平坦区块建筑，原 1.10，`建筑4/6/7` 与外部留出 `建筑5` 出自此存档）；`建筑8` 红石屋原 1.11（均已对齐 `1.21.11`）。
