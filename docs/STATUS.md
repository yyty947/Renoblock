# Renoblock 实时项目看板（唯一活状态 · 严控 <= 80 行）

- **当前阶段**：**Step 5a（v0.1a）切片 3 正式收口（7 包全绿，`56/56` 单测通过，`npm run typecheck` 与 `npm run build:web` 零报错；真实浏览器 Playwright 端到端 0 控制台/页面报错 + `6/6` 视觉 QA PASS；`http://127.0.0.1:19417` 已直接托管 Fluent UI v9 + WebGL2 3D 工作台）**；下一步进入 **切片 4（单包 `npm pack` 洁净机验收 + 200t GameTest + 独立盲审 + 4 栋复测）** 或可先插入 Tauri v2 桌面壳小切片
- **代码与协议状态**：**`GPL-3.0`**；`packages/{contracts,io,core,render,daemon,web,runner}` 七包全绿，**`56/56` 单测通过**；中文版 `skills/renoblock/` 与本机 AGY 已同步，[THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 已登记前端 MIT 依赖
- **最后更新**：2026-12-21

## 并行目录占用锁（动手前先登记，完工必释放）

| 会话 / Worker | 独占目录或文件 | 任务简述 | 状态 |
|---|---|---|---|
| _（当前无活跃目录锁）_ | — | 等待切片 4 或 Tauri 桌面壳启动前登记 | 空闲 |

## 最近 5 项已完成里程碑

1. **[2026-12-21] Step 5a（v0.1a）切片 3 正式收口（`D-24`，Fluent UI v9 + WebGL2 3D 工作台）**：完成纯浏览器子入口 `@renoblock/render/browser`、`RBS3` 4 字节对齐二进制场景与内容寻址 `/atlas?key=`、`hideFluids` DDA 同步、零显存 `uDiffDim` Diff 差异高亮、只读历史迭代回看 LRU、`.litematic`/`.zip` 二进制上传与 `413` 防爆；落地 `packages/web`（Vite 6 + React 19 + Fluent UI v9.75 + `@fluentui/react-motion` + 60fps WebGL2，默认浅色工作室风 + 可扩展 `ThemeConfig`/Tauri Win10 亚克力接缝 + 轻量中文 `i18n` + `1/2/3` 显式工具胶囊 + GPU 拉帘 + 折叠底栏时间轴/分组开关 + 右侧 3 标签检查器 + 懒触发 EULA/6 宿主接入弹窗 + 一键交卷写 `.md`）；`56/56` 单测全绿，Playwright 0 报错、`6/6` 视觉 QA PASS，`19417` 自动托管上线。
2. **[2026-12-21] Step 5a（v0.1a）切片 2.5 盲测打磨与 Neon 复审闭环（`D-23`）**：完成 3 栋真实建筑外部隔离盲测（水下红石基地 `339.4k` / 商业街区 `261.3k` / 山体基地 `255.2k` 首轮 tok）及独立 `Neon (XHigh)` 复审全量修复；`54/54` 单测绿，`7/7` 视觉 QA PASS。
3. **[2026-12-20] Step 5a（v0.1a）切片 2 正式收口与 `D-22` 路线减负**：落地 `packages/daemon`（`127.0.0.1:19417` + 多工程 `proj_<8hex>` 隔离 + 9 工具无状态 HTTP MCP + 6 宿主 `setup`/薄 CLI）与 `skills/renoblock/`；永久移除内置 PI 聊天面板/自建 Harness，锁定 Tauri v2 桌面演进。
4. **[2026-12-20] Step 5a（v0.1a）切片 1 正式收口与 `D-21` 批次间战略校准**：完成 `packages/{contracts,core,render}` 底座与方案 A+ `4×1280×1004` 2× GPU SSAA 渲染升级，视觉 QA 5/5 PASS。
5. **[2026-12-19] Step 5a（v0.1a）Preflight 4 路调研与 Option B+ 终版定稿（`D-20`）**：锁定 `19417` 单守护进程、9 工具无状态 HTTP MCP、`scriptPath` 原生编辑与 45% 瘦身红线。

## 当前唯一焦点与无缝开工指引

- **下一步唯一焦点（按 [DECISIONS.md](DECISIONS.md) `D-20`–`D-24` 推进收尾与发布）**：
  1. ✅ **切片 1（已收口）**：契约扩展 + 核心引擎底座 + 方案 A+ 2× SSAA 渲染；
  2. ✅ **切片 2 + 2.5（已收口）**：`packages/daemon`（`19417` + 9 无状态 HTTP MCP + 6 宿主 `setup`）+ 三案真实盲测与 `Neon (XHigh)` 复审闭环；
  3. ✅ **切片 3（已收口）**：`packages/web` 四层解耦 Fluent UI v9 + WebGL2 多工程 3D 工作台（`19417` 托管，`56/56` 单测绿，`6/6` Playwright 视觉 QA PASS，预留 Tauri v2 + Win10 亚克力接缝）；
  4. 👉 **切片 4（下一步）**：单包 `npm pack` 洁净机验收 + 200t GameTest + 独立盲审 + 4 栋跨档位复测（或按用户节奏先套 Tauri v2 桌面壳 + Win11 Mica / Win10 Acrylic 回退，再统一进切片 4）→ 复测后做充分联网文献调研，净室扩充中文原创技法卡。

## 非紧急优化备忘（Parking Lot · 严格留 v0.1a.1 / v0.1b / v0.2，绝不塞入 v0.1a）

- **v0.1a.1 / v0.1b（`D-18`/`D-20`/`D-21`/`D-22` 后移清单，已永久移除内置 PI 聊天面板与自建 Harness）**：Tauri v2（系统 WebView2）+ NSIS/MSI 桌面安装包与托盘常驻、成熟 UI 库换皮（切片 3 前定型）、`~350 行 block-model-solver.ts` + 1/16 格真实接缝检测、跨轮防 AI 删检查点刷绿审计、3D 曲线 Bishop 标架、可选默认关闭 Hook 插件、其余 4 项深度生存检与楼梯分面挡光、引导需求表单与 M6 色卡器、15 分钟零拆毁快捷包、自动 Diff-Crop Zoom 渲染、`.glb`/`.obj` 导出、多版本物理导出器 + `.schem`/`.nbt` + `draft_component` + 渐进式建筑变化动画与前端回放；`QuickJS-NG` 降级为仅加载不可信第三方脚本时的远期可选加固。
- **v0.2（Pillar B & 跨端扩展）**：`readonly_world_ref` 白名单流式 `.mca`/`.mcc`（1 字节不读 `DistantHorizons.sqlite` 等无关数据、回写仅对修改区块 Copy-on-Write）+ 基于 LOD/灰模体块（Massing Model）的宏观 3D 把握 + 去色/入口对齐克隆盒 70/30 变奏去重度指标 + 2D 语义/红石 X-Ray + `RBush` + 多 Agent 4 原语 + Rust 基岩外包 CLI + 外部 Showcase。
- 本地测试集补充：`temp/存档或建筑/The House`（64 栋 15×15 超平坦区块建筑，原 1.10，`建筑4/6/7` 与外部留出 `建筑5` 出自此存档）；`建筑8` 红石屋原 1.11（均已对齐 `1.21.11`）。
