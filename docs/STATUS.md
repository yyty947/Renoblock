# Renoblock 实时项目看板（唯一活状态 · 严控 <= 80 行）

- **当前阶段**：**Step 5a（v0.1a）切片 3 + 3.5 + 3.6（Impeccable 视觉与动效精修）正式收口（7 包全绿，`56/56` 单测通过，`npm run typecheck` 与 `npm run build:web` 零报错；`/impeccable critique` 从 `18/40` 跃升至 `35/40`、`impeccable detect --cdp` 从 `32` 项告警清零至 `0`、`4/4` 1440/980 实机复验 PASS）**；下一步待择 **切片 4（单包 `npm pack` 洁净机验收 + 200t GameTest + 独立盲审 + 4 栋复测）** 或先套 **Tauri v2 桌面壳**
- **代码与协议状态**：**`GPL-3.0`**；`packages/{contracts,io,core,render,daemon,web,runner}` 七包全绿，**`56/56` 单测通过**；中文版 `skills/renoblock/` 与本机 AGY 已同步，[THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 已登记前端 MIT 依赖
- **最后更新**：2026-12-22

## 并行目录占用锁（动手前先登记，完工必释放）

| 会话 / Worker | 独占目录或文件 | 任务简述 | 状态 |
|---|---|---|---|
| _（当前无活跃目录锁）_ | — | 等待切片 4 或 Tauri 桌面壳启动前登记 | 空闲 |

## 最近 5 项已完成里程碑

1. **[2026-12-22] Step 5a（v0.1a）切片 3.6 · Impeccable 视觉体系、可拖拽 3D 罗盘与动效精修（`D-24` 补充）**：收敛为单一高对比 **WinUI 3 桌面工作室主题**（4 套深色阶主色 `>=5.6:1`、冷灰 Mica 框架 + 纯白 Layer 卡 + 1px 底边控边 + 4px/8px Token 圆角 + 真橙锁语义色块 + 深色中性炭灰画布 `#1B1E23`）；重构**无框可拖拽 3D 方向罗盘**（`5px` 死区拖拽旋镜 + 悬停联亮 3D 选框面 + `±1/±5` 步进）；补齐全部控件 150–220ms 过渡与真正生效的 `data-rb-motion="reduced"`；修清 P0 键盘 `Space/Esc` 劫持、卡片/拉帘键盘可达与 9 处开关 `aria-label`；宽屏 2 排精炼 HUD + 980px 零重叠与底栏 Flex 防腰斩 + 28px 纯中文分组芯片 + 删规则/资源包 7 秒撤销 Toast + `?` 快捷键与四色锁速查；`/impeccable critique` **`18/40 → 35/40`**、`detect --cdp` **`32 → 0` 告警**、`56/56` 单测全绿。
2. **[2026-12-22] Step 5a（v0.1a）切片 3.5 UX 抛光与 3D 粗棱柱选框交互升级**：落地 `GL_TRIANGLES` 3D 粗棱柱选框、`Alt+滚轮` 推拉高亮面、原地编辑规则、文档流历史横幅、删除/回滚二次确认与后端 `pickVoxelInfo`/6 宿主中文修复。
3. **[2026-12-21] Step 5a（v0.1a）切片 3 正式收口（`D-24`）**：完成 `@renoblock/render/browser`、`RBS3` 二进制场景流、内容寻址图集缓存、零显存 Diff 高亮与 `packages/web` 四层解耦 3D 工作台上线 `19417`。
4. **[2026-12-21] Step 5a（v0.1a）切片 2.5 盲测打磨与 Neon 复审闭环（`D-23`）**：完成 3 栋真实建筑外部隔离盲测与独立 `Neon (XHigh)` 复审全量修复；`7/7` 视觉 QA PASS。
5. **[2026-12-20] Step 5a（v0.1a）切片 2 正式收口与 `D-22` 路线减负**：落地 `packages/daemon` 与 `skills/renoblock/`；永久移除内置 PI 聊天面板/自建 Harness，锁定 Tauri v2 桌面演进。

## 当前唯一焦点与无缝开工指引

- **下一步唯一焦点（按 [DECISIONS.md](DECISIONS.md) `D-20`–`D-24` 推进收尾与发布）**：
  1. ✅ **切片 1–3.6（全部收口）**：契约/核心/渲染底座 + `19417` Daemon/MCP/中文 Skill + 三案盲测打磨 + **发布级 WinUI 3 桌面风 WebGL2 3D 工作台**（`56/56` 单测绿，`/impeccable critique` `35/40`，CDP 扫描 `0` 告警）；
  2. 👉 **下一步二选一（待用户拍板）**：① 直接进 **切片 4**（单包 `npm pack` 洁净机验收 + 200t GameTest + 独立盲审 + 4 栋跨档位复测 → 净室扩充中文技法卡）；② 或先开小切片套 **Tauri v2 桌面壳**（Win11 Mica / Win10 Acrylic 回退 + 系统托盘 + NSIS/MSI 安装程序）再统一验收。

## 非紧急优化备忘（Parking Lot · 严格留 v0.1a.1 / v0.1b / v0.2，绝不塞入 v0.1a）

- **v0.1a.1 / v0.1b（`D-18`/`D-20`/`D-21`/`D-22` 后移清单，已永久移除内置 PI 聊天面板与自建 Harness）**：Tauri v2（系统 WebView2）+ NSIS/MSI 桌面安装包与托盘常驻、成熟 UI 库换皮（切片 3 前定型）、`~350 行 block-model-solver.ts` + 1/16 格真实接缝检测、跨轮防 AI 删检查点刷绿审计、3D 曲线 Bishop 标架、可选默认关闭 Hook 插件、其余 4 项深度生存检与楼梯分面挡光、引导需求表单与 M6 色卡器、15 分钟零拆毁快捷包、自动 Diff-Crop Zoom 渲染、`.glb`/`.obj` 导出、多版本物理导出器 + `.schem`/`.nbt` + `draft_component` + 渐进式建筑变化动画与前端回放；`QuickJS-NG` 降级为仅加载不可信第三方脚本时的远期可选加固。
- **v0.2（Pillar B & 跨端扩展）**：`readonly_world_ref` 白名单流式 `.mca`/`.mcc`（1 字节不读 `DistantHorizons.sqlite` 等无关数据、回写仅对修改区块 Copy-on-Write）+ 基于 LOD/灰模体块（Massing Model）的宏观 3D 把握 + 去色/入口对齐克隆盒 70/30 变奏去重度指标 + 2D 语义/红石 X-Ray + `RBush` + 多 Agent 4 原语 + Rust 基岩外包 CLI + 外部 Showcase。
- 本地测试集补充：`temp/存档或建筑/The House`（64 栋 15×15 超平坦区块建筑，原 1.10，`建筑4/6/7` 与外部留出 `建筑5` 出自此存档）；`建筑8` 红石屋原 1.11（均已对齐 `1.21.11`）。
