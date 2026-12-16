# Renoblock 实时项目看板（唯一活状态 · 严控 <= 80 行）

- **当前阶段**：**Step 3 已完成并通过首次里程碑只读盲审 + 视觉质检**，**下一步启动 Step 4（`pi-ai` 视觉预检、读图闸门、`runs/` 黑匣子、双面盲选与真机 GameTest 闭环）**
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

- **待你顺手验货**：① Step 3 视觉对比图与三色锁图见 `step3_visual_proof.md`（原图与 `B4/B6` 1:1 导出投影在 `temp/step3_verify_exports/`）；② 建议开 Step 4 前先运行 `/compact` 清爽上下文（全部核心状态已同步至持久锚点）。
- **下一步焦点（执行 [docs/IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) Step 4 · 2 天）**：
  1. 在 `packages/runner` 跑通 `pi-ai` 随机色块短码视觉预检（验明真看到完整图片字节）；
  2. 接通 `03` 读图闸门（绑 `baseVolumeHash` 永久缓存，含资源包 `HIGH` 偏移 1 句识包确认）→ 轻探针按需钻取（`probeRegion`/`traceNetwork`/`inspectPackBlocks`）→ 首开间试改 → 2 轮盲审整份重编译完整 `runs/` 黑匣子 + `renoblock replay --from=03|04|05`；
  3. M0 本地脚本走 Node 子进程，严守 **1 栋 1 请求 + `max_output_tokens >= 32000`** 与 L1/L2/L3 分级（对齐 `deterministicNoise3D` 与实际 `ctx` 签名）；跑资源包换色反转、Java 21 无头 GameTest / 真机 200-tick 验收，以及向用户索取外部封存的 `建筑5` 完成最终双面盲选。

## 非紧急优化备忘（Parking Lot · 不打断当前主线）

- **首次盲审留存的轻量加固（v0.1a 顺手补齐）**：`resource-pack.ts` `.zip` 64 MiB 熔断 + 顶层目录剥离 + 大小写无关 `assets/`；`vanilla-assets.ts` Windows 防毒重试改名；`webgl-host.ts` 补探 `%ProgramFiles%`/`%LOCALAPPDATA%` Chrome；`computeBlockLight3D` 15→1 桶队列；`locks.ts` 补村民交易格 `y+1` 活板门/工作站锁；`script-ctx.ts` 补 `withWallFrame`、`draftRef?` 及外扩后 BOM 坐标对齐。
- **v0.1a/v0.1b 独占小功能**：3D 夜景暖光 + MiniHUD 暗点红框、自动楼层切片/揭屋顶、`gl.SCISSOR_TEST` 拉帘对比、零拆毁 15 分钟快捷包、`RenovationSwatch` 吸管。
- **v0.2（Pillar B & 跨端扩展）**：多核流式 `.mca`/`.mcc`（相对地表 `DTM` 多高度层扫描）+ 2D 语义/红石 X-Ray + `RBush` + 保魂双轨大城美学闭环 + 多 Agent 4 原语 + Rust 基岩外包 CLI + 外部 Showcase。
- 本地测试集补充：`temp/存档或建筑/The House`（64 栋 15×15 超平坦区块建筑，原 1.10，`建筑4/6/7` 与外部留出 `建筑5` 出自此存档）；`建筑8` 红石屋原 1.11（均已对齐 `1.21.11`）。
