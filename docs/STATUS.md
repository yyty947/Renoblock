# Renoblock 实时项目看板（唯一活状态 · 严控 <= 80 行）

- **当前阶段**：**Step 5a（v0.1a）切片 3 + 3.5 正式收口（7 包全绿，`56/56` 单测通过，`npm run typecheck` 与 `npm run build:web` 零报错；真实侧边浏览器 `980×900` 窄屏与宽屏全项复验 PASS；`http://127.0.0.1:19417` 已直接托管 WinUI 3 桌面风 WebGL2 3D 工作台）**；下一步进入 **切片 4（单包 `npm pack` 洁净机验收 + 200t GameTest + 独立盲审 + 4 栋复测）** 或先套 **Tauri v2 桌面壳（Win11 Mica / Win10 Acrylic 回退）**
- **代码与协议状态**：**`GPL-3.0`**；`packages/{contracts,io,core,render,daemon,web,runner}` 七包全绿，**`56/56` 单测通过**；中文版 `skills/renoblock/` 与本机 AGY 已同步，[THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 已登记前端 MIT 依赖
- **最后更新**：2026-12-22

## 并行目录占用锁（动手前先登记，完工必释放）

| 会话 / Worker | 独占目录或文件 | 任务简述 | 状态 |
|---|---|---|---|
| _（当前无活跃目录锁）_ | — | 等待切片 4 或 Tauri 桌面壳启动前登记 | 空闲 |

## 最近 5 项已完成里程碑

1. **[2026-12-22] Step 5a（v0.1a）切片 3.5 UX 抛光、WinUI 3 主题与 3D 选框交互升级（`D-24` 补充）**：拒绝锁死 `~9.74.4` 的早期第三方样式包，用官方稳定 Fluent Token 自建默认 **WinUI 3 桌面风**（并支持 Fluent 2 / Teams 切换）；用 `GL_TRIANGLES` 3D 粗棱柱+半透明面+隔墙透视替代 Windows 1px 细线，落地 **`Alt+滚轮`（+Shift 5 格）高亮面推拉 + 右下角可点 3D 坐标轴 6 面切换器 + 原地编辑已有规则**；历史回看黄条改文档流顶部细条，视口改容器查询窄屏防撞，修掉 `pickVoxelInfo` 空白坐标与恢复全部分组误重置剖切 Bug，加删除/回滚二次确认并完成锁等级/原因、审计、楼层、方位与 6 宿主说明全量汉化；`56/56` 单测绿，侧边浏览器 `980×900` 实操复验全项 PASS。
2. **[2026-12-21] Step 5a（v0.1a）切片 3 正式收口（`D-24`，Fluent UI v9 + WebGL2 3D 工作台）**：完成 `@renoblock/render/browser`、`RBS3` 二进制场景与内容寻址图集缓存、零显存 Diff 高亮、只读历史回看 LRU 与 `packages/web` 四层解耦 3D 工作台首版上线 `19417`。
3. **[2026-12-21] Step 5a（v0.1a）切片 2.5 盲测打磨与 Neon 复审闭环（`D-23`）**：完成 3 栋真实建筑外部隔离盲测及独立 `Neon (XHigh)` 复审全量修复；`54/54` 单测绿，`7/7` 视觉 QA PASS。
4. **[2026-12-20] Step 5a（v0.1a）切片 2 正式收口与 `D-22` 路线减负**：落地 `packages/daemon` 与 `skills/renoblock/`；永久移除内置 PI 聊天面板/自建 Harness，锁定 Tauri v2 桌面演进。
5. **[2026-12-20] Step 5a（v0.1a）切片 1 正式收口与 `D-21` 批次间战略校准**：完成底座与方案 A+ `4×1280×1004` 2× GPU SSAA 渲染升级。

## 当前唯一焦点与无缝开工指引

- **下一步唯一焦点（按 [DECISIONS.md](DECISIONS.md) `D-20`–`D-24` 推进收尾与发布）**：
  1. ✅ **切片 1–3.5（全部收口）**：契约/核心/渲染底座 + `19417` Daemon/MCP/中文 Skill + 三案盲测打磨 + **WinUI 3 桌面风 WebGL2 3D 工作台（含粗棱柱选框、`Alt+滚轮`、3D 坐标轴 6 面切换与全量中文交互）**，`56/56` 单测绿，侧边浏览器实操复验 PASS；
  2. 👉 **下一步二选一（待用户拍板）**：① 直接进 **切片 4**（单包 `npm pack` 洁净机验收 + 200t GameTest + 独立盲审 + 4 栋跨档位复测 → 净室扩充中文技法卡）；② 或先开小切片套 **Tauri v2 桌面壳**（Win11 Mica / Win10 Acrylic 回退 + 系统托盘 + NSIS/MSI 安装程序）再统一验收。

## 非紧急优化备忘（Parking Lot · 严格留 v0.1a.1 / v0.1b / v0.2，绝不塞入 v0.1a）

- **v0.1a.1 / v0.1b（`D-18`/`D-20`/`D-21`/`D-22` 后移清单，已永久移除内置 PI 聊天面板与自建 Harness）**：Tauri v2（系统 WebView2）+ NSIS/MSI 桌面安装包与托盘常驻、成熟 UI 库换皮（切片 3 前定型）、`~350 行 block-model-solver.ts` + 1/16 格真实接缝检测、跨轮防 AI 删检查点刷绿审计、3D 曲线 Bishop 标架、可选默认关闭 Hook 插件、其余 4 项深度生存检与楼梯分面挡光、引导需求表单与 M6 色卡器、15 分钟零拆毁快捷包、自动 Diff-Crop Zoom 渲染、`.glb`/`.obj` 导出、多版本物理导出器 + `.schem`/`.nbt` + `draft_component` + 渐进式建筑变化动画与前端回放；`QuickJS-NG` 降级为仅加载不可信第三方脚本时的远期可选加固。
- **v0.2（Pillar B & 跨端扩展）**：`readonly_world_ref` 白名单流式 `.mca`/`.mcc`（1 字节不读 `DistantHorizons.sqlite` 等无关数据、回写仅对修改区块 Copy-on-Write）+ 基于 LOD/灰模体块（Massing Model）的宏观 3D 把握 + 去色/入口对齐克隆盒 70/30 变奏去重度指标 + 2D 语义/红石 X-Ray + `RBush` + 多 Agent 4 原语 + Rust 基岩外包 CLI + 外部 Showcase。
- 本地测试集补充：`temp/存档或建筑/The House`（64 栋 15×15 超平坦区块建筑，原 1.10，`建筑4/6/7` 与外部留出 `建筑5` 出自此存档）；`建筑8` 红石屋原 1.11（均已对齐 `1.21.11`）。
