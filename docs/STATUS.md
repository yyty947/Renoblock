# Renoblock 实时项目看板（唯一活状态 · 严控 <= 80 行）

- **当前阶段**：**Milestone 0 正式收官；Step 5a（v0.1a）4 路 Preflight + `Neon XHigh` 挑刺审阅 + Option B+ 仲裁 + 多工程隔离全部定稿落盘（`D-20`，`38/38` 单测全绿）**；准备在新对话直接开工 **Step 5a 切片 1**
- **代码与协议状态**：**`GPL-3.0`**；`packages/{contracts,io,core,render,runner}` 五包全绿，**`38/38` 单测通过**
- **最后更新**：2026-12-19

## 并行目录占用锁（动手前先登记，完工必释放）

| 会话 / Worker | 独占目录或文件 | 任务简述 | 状态 |
|---|---|---|---|
| *(当前无进行中的并行写入任务)* | — | — | 空闲 |

## 最近 5 项已完成里程碑

1. **[2026-12-19] Step 5a（v0.1a）Preflight 4 路调研、`Neon XHigh` 挑刺与 Option B+ / 工程隔离终版定稿（`D-20`）**：完成 6 大宿主 MCP/超时/MCP Apps、插件分发/DeepSeek 生态、多版本资源包轮子与 Daemon/WebGL2/UI 解耦 4 路 `Helium XHigh` 调研 + `Neon XHigh` 计划挑刺与 CLI vs MCP 独立仲裁；锁定 **Option B+（端口 `19417` 单守护进程、9 工具无状态 Streamable HTTP MCP、`scriptPath` 原生文件编辑、零 `mcp-stdio`、`<6s`/`<=280KB` 提速、多工程 `proj_<8hex>` 隔离 + 自定义 `displayName` + `embedded_schematic`/`readonly_world_ref` 分层存储、4 层解耦 Vite+React19+WebGL2 工作台、懒触发 Mojang EULA、45% 瘦身）**，释放全部 Swarm 成员准备新对话轻装开工切片 1。
2. **[2026-12-19] 4 组跨模型实测、`Helium XHigh` 思维链排雷与 `DeepSeek max` A/B 验收通关（`D-19`，M0 收官）**：完成 `DeepSeek max` + `GLM-5.3-Flash max` 4 组基准与 8 项 Harness 排雷（`bd3dce3`，`38/38` 单测全绿）；`B5` 跃升 1 轮零硬伤 `B-` PASS（14/14 分组试退 0 回归），200-tick GameTest 6/6 PASS。
3. **[2026-12-19] `建筑5` 过线确认、`GLM-5.3-Flash max` 离线接入与本地 3D 框选批注落地（`D-18`）**：确认 `建筑5` `Option B/C` 过线；本地开发预览台 `scripts/dev-viewer.mjs` + `start-dev-viewer.bat` 移入 `.gitignore`。
4. **[2026-12-18] Step 4 `packages/runner`、200-tick 官方无头 GameTest、资源包反事实与 `建筑5` 盲选揭晓**：全套黑匣子流水线与双向保魂验证过线。
5. **[2026-12-18] Phase B / B+ 四档锁、活塞链/楼梯/木门放行、安全外扩与开放式室内识别通关**：核心引擎与渲染底座成型。

## 当前唯一焦点与无缝开工指引

- **下一步唯一焦点（新对话直接按 [DECISIONS.md](DECISIONS.md) `D-20` 启动 Step 5a · v0.1a 切片 1 → 4）**：
  1. **切片 1（核心渲染提速 + 宿主底座，验收门：`100³` `B3` 端到端 `<=6s` & `<=350 KiB`）**：
     - 契约补 `ZoneIntentRule`（含 `locked` 档）、`SurvivalPaletteFilter`、`ProjectRecord`（`embedded_schematic`/`readonly_world_ref` + `displayName`）、`PlanProposal`；
     - `packages/core`：正交 2D 立面图、`skylight_deck` 地板标、`ctx.copyState`、前置静态 Linter、紧凑写入 Diff、`computeSkyColumnLight` + 无上限暗点、`auditSurvival` 补 **岩浆近木火灾 + 村民交易格 `y+1` 锁**、解耦 `trialRevertGroup`（传缓存 `fullMat`）；
     - `packages/render`：共享着色器（2 字节 `aLight` + `uNightMix` 0ms 昼夜）、拆离动态叠层（`locks`/`darkspots`/`entities`）+ 1-bit 占用位图 + `MeshAccumulator` TypedArray、快速 `640×480` 2×2 **JPEG（`<=280 KiB`）** + GPU 裁剪 + 无浏览器纯 CPU 2D 降级、5 处 `resource-pack.ts` 修复（`{sprite}`/`supported_formats`/Zip-Slip+64MiB/`.mcmeta` 帧高/云杉白桦干叶染色）+ `iron_chain`/`chain` 别名 + Chrome 补探 + Windows 重试改名；
  2. **切片 2（`packages/daemon` 端口 `19417` + 多工程隔离 + 9 无状态 HTTP MCP + 短 `SKILL.md` + `setup`/`call`/`gametest` CLI）** → **切片 3（4 层解耦 Vite+React19+WebGL2 `packages/web` 多工程工作台，懒触发 EULA）** → **切片 4（单包 `npm pack` 洁净机验收 + 200t GameTest + 盲审 + 4 栋跨档位复测）**。

## 非紧急优化备忘（Parking Lot · 严格留 v0.1a.1 / v0.1b / v0.2，绝不塞入 v0.1a）

- **v0.1a.1 / v0.1b（`D-18`/`D-20` 后移清单）**：`~350 行 block-model-solver.ts`、其余 4 项深度生存检（农田/冰雪/信标/湖底暗井）与楼梯分面挡光、引导需求表单与 M6 色卡器、15 分钟零拆毁快捷包、自动 Diff-Crop Zoom 渲染、独立 `renoblock-plugins` 仓、`.glb`/`.obj` 3D 模型导出、内置 PI 聊天面板 + QuickJS-NG 沙盒 + 多版本物理导出器 + `.schem`/`.nbt` + `draft_component` + `plan_scratchpad` + **渐进式建筑变化动画（可禁用）与交稿后纯前端实时步骤回放** + 可选 `<150KB` MCP App 小卡片。
- **v0.2（Pillar B & 跨端扩展）**：`readonly_world_ref` 白名单流式 `.mca`/`.mcc`（1 字节不读 `DistantHorizons.sqlite` 等无关数据、回写仅对修改区块 Copy-on-Write）+ 基于 LOD/灰模体块（Massing Model）的宏观 3D 把握 + 2D 语义/红石 X-Ray + `RBush` + 多 Agent 4 原语 + Rust 基岩外包 CLI + 外部 Showcase。
- 本地测试集补充：`temp/存档或建筑/The House`（64 栋 15×15 超平坦区块建筑，原 1.10，`建筑4/6/7` 与外部留出 `建筑5` 出自此存档）；`建筑8` 红石屋原 1.11（均已对齐 `1.21.11`）。
