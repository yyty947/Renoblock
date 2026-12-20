# Renoblock 实时项目看板（唯一活状态 · 严控 <= 80 行）

- **当前阶段**：**Step 5a（v0.1a）切片 2 正式收口（6 包 `50/50` 单测全绿，`tsc -b --noEmit` 零报错；`B3` 真实 HTTP MCP + WebGL2 2× SSAA `script_apply` 4 独立高清图 `1.13s` / `583 KiB`、子进程 `110ms`、`dsh` 拼图 `0.98s` / `280 KiB`、`trial_revert` `144ms`）**；待命定夺 UI 库并启动 **切片 3**
- **代码与协议状态**：**`GPL-3.0`**；`packages/{contracts,io,core,render,daemon,runner}` 六包全绿，**`50/50` 单测通过**；`skills/renoblock/`（`SKILL.md` + 4 份原创技法卡）就绪
- **最后更新**：2026-12-20

## 并行目录占用锁（动手前先登记，完工必释放）

| 会话 / Worker | 独占目录或文件 | 任务简述 | 状态 |
|---|---|---|---|
| *(当前无进行中的并行写入任务)* | — | — | 空闲 |

## 最近 5 项已完成里程碑

1. **[2026-12-20] Step 5a（v0.1a）切片 2 正式收口与 `D-22` 路线减负**：落地 `packages/daemon`（`127.0.0.1:19417` + `Host`/`Origin` + WebUI 隐形内存 CSRF + `daemon.json` 单实例守卫 + 多工程 `proj_<8hex>` 零冗余隔离 + `KeyedMutex`/`expectedRevision` OCC/`opId` 128 环 + 无 Hook 三层同步与 SSE + `v8` 序列化 `<115ms` 子进程 Worker + 9 工具无状态 HTTP MCP + `?client=<h>&images=inline|path&layout=separate|grid` + 6 宿主无 BOM `.bak` `setup` + 极薄 CLI + `gametest` 去重抽离）与 `skills/renoblock/`（~850 tok `SKILL.md` + 4 份 100% 原创技法卡）；6 包 `50/50` 单测绿，`B3` 实测 `agy` `1.13s`、`dsh` `0.98s`、`B5` `142ms`；同步落盘 `D-22`（永久移除内置 PI 聊天面板/自建 Harness，锁定后期 Tauri v2 WebView2 桌面端演进）。
2. **[2026-12-20] Step 5a（v0.1a）切片 1 正式收口与 `D-21` 批次间战略校准**：完成 `packages/{contracts,core,render}` 全部底座与方案 A+ `4×1280×1004` 2× GPU 超采样（92% 像素质心居中）渲染升级，`47/47` 单测全绿，视觉 QA 5/5 PASS。
3. **[2026-12-19] Step 5a（v0.1a）Preflight 4 路调研、`Neon XHigh` 挑刺与 Option B+ / 工程隔离终版定稿（`D-20`）**：锁定 `19417` 单守护进程、9 工具无状态 HTTP MCP、`scriptPath` 原生编辑、多工程隔离与 45% 瘦身红线。
4. **[2026-12-19] 4 组跨模型实测、`Helium XHigh` 思维链排雷与 `DeepSeek max` A/B 验收通关（`D-19`，M0 收官）**：完成 `DeepSeek max` + `GLM-5.3-Flash max` 基准与 8 项 Harness 排雷（`bd3dce3`），200-tick GameTest 6/6 PASS。
5. **[2026-12-19] `建筑5` 过线确认、`GLM-5.3-Flash max` 离线接入与本地 3D 框选批注落地（`D-18`）**：本地开发预览台移入 `.gitignore`。

## 当前唯一焦点与无缝开工指引

- **下一步唯一焦点（按 [DECISIONS.md](DECISIONS.md) `D-20`/`D-21`/`D-22` 推进 Step 5a · v0.1a 切片 3 → 4）**：
  1. ✅ **切片 1（已收口）**：契约扩展 + 核心引擎底座 + 方案 A+ `4×1280×1004` 2× SSAA 渲染提速与兼容修复；
  2. ✅ **切片 2（已收口）**：`packages/daemon`（端口 `19417` + 多工程零冗余隔离 + 9 无状态 HTTP MCP + 无 Hook 三层同步 + `<115ms` 子进程 Worker + 6 宿主 `setup`/薄 CLI）+ `skills/renoblock/`（`SKILL.md` + 4 份原创技法卡），`50/50` 单测绿，`B3` 端到端 `0.98–1.13s`；
  3. 👉 **切片 3（下一步，动手前先 10 分钟拍板成熟 UI 库：Fluent UI React v9 暗色 vs shadcn/Radix 等）**：4 层解耦 Vite+React19+WebGL2 `packages/web` 多工程 3D 工作台（多工程选项卡、懒触发 Mojang EULA 弹窗+BMCLAPI、DDA 3D 框选批注+一键复制变更提示、拉帘对比/0ms 夜景暖光/暗点红框/楼层剖切/按组开关、SSE 方案审批卡、接入 AI 指引、导出原位投影与 `Recycle-First` 净材料单）；
  4. **切片 4**：单包 `npm pack` 洁净机验收 + 200t GameTest + 独立盲审 + 4 栋跨档位复测 → 复测后按用户方向做充分联网文献调研，净室扩充原创技法卡。

## 非紧急优化备忘（Parking Lot · 严格留 v0.1a.1 / v0.1b / v0.2，绝不塞入 v0.1a）

- **v0.1a.1 / v0.1b（`D-18`/`D-20`/`D-21`/`D-22` 后移清单，已永久移除内置 PI 聊天面板与自建 Harness）**：Tauri v2（系统 WebView2）+ NSIS/MSI 桌面安装包与托盘常驻、成熟 UI 库换皮（切片 3 前定型）、`~350 行 block-model-solver.ts` + 1/16 格真实接缝检测、跨轮防 AI 删检查点刷绿审计、3D 曲线 Bishop 标架、可选默认关闭 Hook 插件、其余 4 项深度生存检与楼梯分面挡光、引导需求表单与 M6 色卡器、15 分钟零拆毁快捷包、自动 Diff-Crop Zoom 渲染、`.glb`/`.obj` 导出、多版本物理导出器 + `.schem`/`.nbt` + `draft_component` + 渐进式建筑变化动画与前端回放；`QuickJS-NG` 降级为仅加载不可信第三方脚本时的远期可选加固。
- **v0.2（Pillar B & 跨端扩展）**：`readonly_world_ref` 白名单流式 `.mca`/`.mcc`（1 字节不读 `DistantHorizons.sqlite` 等无关数据、回写仅对修改区块 Copy-on-Write）+ 基于 LOD/灰模体块（Massing Model）的宏观 3D 把握 + 去色/入口对齐克隆盒 70/30 变奏去重度指标 + 2D 语义/红石 X-Ray + `RBush` + 多 Agent 4 原语 + Rust 基岩外包 CLI + 外部 Showcase。
- 本地测试集补充：`temp/存档或建筑/The House`（64 栋 15×15 超平坦区块建筑，原 1.10，`建筑4/6/7` 与外部留出 `建筑5` 出自此存档）；`建筑8` 红石屋原 1.11（均已对齐 `1.21.11`）。
