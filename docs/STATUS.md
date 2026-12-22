# Renoblock 实时项目看板（唯一活状态 · 严控 <= 80 行）

- **当前阶段**：**Step 5a（v0.1a）切片 3.7.2 + 顶栏滑动指示条 & 退场保活抛光收口（`6c44a67`，7 包全绿，`65/65` 单测通过，`typecheck`/`build:web`/`impeccable` 0 告警，WebUI 阶段冻结并沉淀 [UI_DESIGN_SYSTEM.md](UI_DESIGN_SYSTEM.md) §9 后续演进清单）**；下一步建议先跑 **切片 4（单包 `npm pack` 洁净机验收 + 200t GameTest + 独立盲审 + 4 栋复测）**，验收封板后再套 **Tauri v2 桌面壳**
- **代码与协议状态**：**`GPL-3.0`**；`packages/{contracts,io,core,render,daemon,web,runner}` 七包全绿，**`65/65` 单测通过**；中文版 `skills/renoblock/` 已同步本机 AGY，权威规范 [UI_DESIGN_SYSTEM.md](UI_DESIGN_SYSTEM.md) 已同步更新
- **最后更新**：2026-12-22

## 并行目录占用锁（动手前先登记，完工必释放）

| 会话 / Worker | 独占目录或文件 | 任务简述 | 状态 |
|---|---|---|---|
| _（当前无活跃目录锁）_ | — | 等待切片 4 或 Tauri 桌面壳启动前登记 | 空闲 |

## 最近 5 项已完成里程碑

1. **[2026-12-22] Step 5a（v0.1a）切片 3.7.2 · 斜向流水网格、锐利像素采样、对称动效与卡加载 Bug 清零（`D-25` 补充）**：
   - **渲染与 3D 动效**：`mesher.ts` 落地原版 MC `LiquidBlockRenderer` 4 角加权平均斜向流水/岩浆网格（支持含水方块衔接与梯形侧面）；`voxelEngine.ts` 移除导致 D3D11 近景双线性发糊的 `EXT_texture_filter_anisotropic`，改纯 `NEAREST_MIPMAP_NEAREST + MAG NEAREST` 保持 16×16 像素锐利边缘并抗闪烁；rAF 停帧自动归零 `lastFrameMs`，实现疾跑 FOV 加速/缩回 `200ms` 完全对称过渡与透视聚焦 `215ms` 丝滑渐进/渐出。
   - **界面与状态机修复**：修清从已翻新工程切往未翻新工程时 `hasCurrent` 延迟翻转打断请求且漏清 `currentLoading` 导致「正在更新 3D 场景…」永久卡死的根因（新增 `detailMatchesProject` 守卫与单调请求序号）；统一页签为同款数字红标（移走黄点与静态计数）；未改造方案分组彻底不显 3D 框且改用 `rb-strip-collapse` 平滑展开说明卡；给透视条、加载胶囊与全量 Fluent `Listbox`/`MenuPopover`/`PopoverSurface` 下拉菜单补齐独立 `translate/scale` 展开动画。
2. **[2026-12-22] Step 5a（v0.1a）切片 3.7.1 · 实机体验抛光、漫游双击 W 疾跑与 WebUI↔Agent 协作同步闭环（`D-25` 补充）**：
   - 落地 1 格外圈虚拟空气壳暖光溢散、侧栏/底栏伸缩 0 帧黑闪、拉帘 `::before` 拖柄恢复、左下安全区 Toast + MC 双击 `W` 疾跑/滚轮调速、生存选材消歧义与 `ai.busy` 自动轻锁及未同步计数追踪。
3. **[2026-12-22] Step 5a（v0.1a）切片 3.7 · 全栈 3D 引擎升级、全局资源包、铁轨松绑、UI 重整与 `Neon XHigh` 复审闭环（`D-25`）**：
   - 完成 3 批次全栈升级（全局资源包、1A 铁轨松绑、平滑光照/半透明玻璃/真双箱子/旁观者剔除/透视聚焦/自由漫游、[UI_DESIGN_SYSTEM.md](UI_DESIGN_SYSTEM.md) 与生存/创造联动）+ `Neon XHigh` 复审 8 P0 + 6 P1 清零。
4. **[2026-12-22] Step 5a（v0.1a）切片 3.6 · Impeccable 视觉体系、可拖拽 3D 罗盘与动效精修（`D-24` 补充）**：收敛单一高对比 WinUI 3 桌面工作室体系与无框可拖拽 3D 罗盘（`18/40 → 35/40`）。
5. **[2026-12-22] Step 5a（v0.1a）切片 3.5 UX 抛光与 3D 粗棱柱选框交互升级**：落地 `GL_TRIANGLES` 3D 粗棱柱选框、`Alt+滚轮` 推拉高亮面与文档流历史横幅。

## 当前唯一焦点与无缝开工指引

- **下一步唯一焦点（按 [DECISIONS.md](DECISIONS.md) `D-20`–`D-25` 推进收尾与发布）**：
  1. ✅ **切片 1–3.7.2（全部收口）**：核心底座 + `19417` Daemon/MCP/中文 Skill + 完整 WinUI 3 3D 工作台（斜向流水网格/纯 `NEAREST_MIPMAP_NEAREST` 锐利像素采样/外墙虚拟空气壳暖光/零黑闪伸缩/真双箱子/对称透视聚焦与双击 W 疾跑/统一角标与全下拉菜单动效/零卡死场景加载/全局资源包/铁轨松绑/AI 施工期自动轻锁与同步闭环）（`65/65` 单测全绿、`impeccable` 0 告警）；
  2. 👉 **下一步二选一（待用户拍板）**：① 直接进 **切片 4**（单包 `npm pack` 洁净机验收 + 200t GameTest + 独立盲审 + 4 栋跨档位复测 → 净室扩充中文技法卡）；② 或先开小切片套 **Tauri v2 桌面壳**（Win11 Mica / Win10 Acrylic 回退 + 系统托盘 + NSIS/MSI 安装程序）再统一验收。

## 非紧急优化备忘（Parking Lot · 严格留 v0.1a.1 / v0.1b / v0.2，绝不塞入 v0.1a）

- **v0.1a.1 / v0.1b（`D-18`/`D-20`/`D-22`/`D-26` 排期清单，已永久移除内置 PI 聊天面板与自建 Harness）**：**轻量级单建筑 `.mca` 本地存档读写与 Copy-on-Write 自动备份回写**（含 `.minecraft/saves` + 维度选择与 `session.lock` 占用检测，零 Litematica 上手，详见 `D-26`）、Tauri v2（系统 WebView2 + Win11 Mica/Win10 Acrylic 回退 + 无边框标题栏 + NSIS/MSI 安装包 + 托盘常驻）、首次上手交互式新手引导、引导需求表单与 M6 色卡器、`~350 行 block-model-solver.ts` + 1/16 格真实接缝检测、跨轮防 AI 删检查点刷绿审计、3D 曲线 Bishop 标架、可选默认关闭 Hook 插件、其余 4 项深度生存检与楼梯分面挡光、15 分钟零拆毁快捷包、自动 Diff-Crop Zoom 渲染、`.glb`/`.obj` 导出、多版本物理导出器 + `.schem`/`.nbt` + `draft_component` + 渐进式建筑变化动画与前端回放；`QuickJS-NG` 降级为仅加载不可信第三方脚本时的远期可选加固。
- **v0.2（Pillar B 核心护城河 · `D-26`）**：① **多 Agent 协同**（主干道冻结 + 独占 3D 空间租约 + 稀疏 `.vpatch` + 共享黑板）；② **超大建筑与 `2000×2000+` 城市群**（多核白名单流式 `.mca`/`.mcc`、2D 语义/地下红石 X-Ray 瓦片地图下钻 `<=192³` 3D 视口 + 邻域只读上下文 + 基于 LOD/灰模体块的宏观把握 + `RBush` + 克隆盒 70/30 变奏）；③ **深度红石工程**（允许 Agent 自主设计搭建合适红石装置，并配套无头/真机仿真工具验证闭环）；④ Rust 基岩外包 CLI 与外部 Showcase。
- 本地测试集补充：`temp/存档或建筑/The House`（64 栋 15×15 超平坦区块建筑，原 1.10，`建筑4/6/7` 与外部留出 `建筑5` 出自此存档）；`建筑8` 红石屋原 1.11（均已对齐 `1.21.11`）。
