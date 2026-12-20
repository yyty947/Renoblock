# Renoblock 实时项目看板（唯一活状态 · 严控 <= 80 行）

- **当前阶段**：**Step 5a（v0.1a）切片 1 正式收口 + `D-21` 方案 A+ 独立高清多图落盘（`47/47` 单测全绿，`B3` 端到端 `0.74–0.85s`，4 张独立 `1280×960` 2× SSAA 全部 `q=0.90` 总计 `527.4 KiB` / Base64 `703 KiB`，2×2 拼图 `241 KiB`，纯 CPU 软渲染 `155ms`）**；待命启动 **切片 2**
- **代码与协议状态**：**`GPL-3.0`**；`packages/{contracts,io,core,render,runner}` 五包全绿，**`47/47` 单测通过**
- **最后更新**：2026-12-20

## 并行目录占用锁（动手前先登记，完工必释放）

| 会话 / Worker | 独占目录或文件 | 任务简述 | 状态 |
|---|---|---|---|
| *(当前无进行中的并行写入任务)* | — | — | 空闲 |

## 最近 5 项已完成里程碑

1. **[2026-12-20] Step 5a（v0.1a）切片 1 正式收口与 `D-21` 批次间战略校准**：完成 `packages/{contracts,core,render}` 全部切片 1 底座与 **方案 A+** 渲染升级（`layout: "separate"` 4×`1280×960` 独立 2× GPU 超采样总计 `<= 600 KiB` + `layout: "grid"` `1624×1338` `<= 350 KiB` JPEG + 软渲染/帧缓冲保护 + `focusBounds` 地上建筑局部聚焦 + 纯 CPU 2D 降级）；全仓 `47/47` 单测全绿，`B3` 端到端 `0.74–0.85s`、4 独立图全部 `q=0.90` 共 `527.4 KiB`（Base64 `703 KiB`）、真实 `100³` `1.06s`，锁定 `D-21` 收敛版 Option B+ 与净室边界。
2. **[2026-12-19] Step 5a（v0.1a）Preflight 4 路调研、`Neon XHigh` 挑刺与 Option B+ / 工程隔离终版定稿（`D-20`）**：锁定端口 `19417` 单守护进程、9 工具无状态 HTTP MCP、`scriptPath` 原生编辑、多工程隔离、4 层解耦 Vite+React19+WebGL2、懒触发 EULA 与 45% 瘦身红线。
3. **[2026-12-19] 4 组跨模型实测、`Helium XHigh` 思维链排雷与 `DeepSeek max` A/B 验收通关（`D-19`，M0 收官）**：完成 `DeepSeek max` + `GLM-5.3-Flash max` 基准与 8 项 Harness 排雷（`bd3dce3`），200-tick GameTest 6/6 PASS。
4. **[2026-12-19] `建筑5` 过线确认、`GLM-5.3-Flash max` 离线接入与本地 3D 框选批注落地（`D-18`）**：本地开发预览台移入 `.gitignore`。
5. **[2026-12-18] Step 4 `packages/runner`、200-tick 官方无头 GameTest、资源包反事实与 `建筑5` 盲选揭晓**：全套黑匣子流水线与双向保魂验证过线。

## 当前唯一焦点与无缝开工指引

- **下一步唯一焦点（按 [DECISIONS.md](DECISIONS.md) `D-20`/`D-21` 启动 Step 5a · v0.1a 切片 2 → 4）**：
  1. ✅ **切片 1（已收口）**：契约扩展 + 核心引擎底座 + 方案 A+ `4×1280×960` 独立多图/1080p 2× SSAA 渲染提速与兼容修复（`B3` `0.74–0.85s`、4 独立图 `527 KiB`，`47/47` 单测绿，视觉 QA PASS）；
  2. 👉 **切片 2（待命下一步：`packages/daemon` + 9 无状态 HTTP MCP + 短 `SKILL.md` / 4 份原创技法卡 + CLI）**：端口 `19417` 单进程 `node:http`（`127.0.0.1` + `Host`/`Origin` + WebUI 隐形 CSRF + `daemon.json`）、多工程 `proj_<8hex>` 隔离 + 自定义 `displayName` + `embedded_schematic` 零冗余存储、`KeyedMutex` + `expectedRevision` OCC + `opId` 幂等环 + `?client=<h>&images=inline|path&layout=separate|grid`（OpenCode 自动 `path`、`dsh` 自动 `grid`）+ 无 Hook 三层状态同步（`revisionLog` 冲突增量回吐 + 真无状态 `syncHeader`）+ 完整报告/原图双通道落盘 + SSE、工作区 `./renoblock_<projectId>.mjs` 子进程吐补丁 + 守护进程缓存物化/审计、9 MCP 工具、~800–1,000 tok `SKILL.md` + 4 份原创 `references/*.md`（映射 `get_guide`）与 `start|stop|status|setup|gametest|call` CLI；
  3. **切片 3（4 层解耦 Vite+React19+WebGL2 `packages/web` 多工程工作台，懒触发 EULA + 一键复制变更提示）** → **切片 4（单包 `npm pack` 洁净机验收 + 200t GameTest + 盲审 + 4 栋跨档位复测）**。

## 非紧急优化备忘（Parking Lot · 严格留 v0.1a.1 / v0.1b / v0.2，绝不塞入 v0.1a）

- **v0.1a.1 / v0.1b（`D-18`/`D-20`/`D-21` 后移清单）**：`~350 行 block-model-solver.ts` + 基于自研模型解析器的 1/16 格真实接缝间距检测、跨轮防 AI 删检查点刷绿审计、3D 曲线平行传输标架（Bishop Frame）、可选默认关闭的增量状态 Hook 插件、其余 4 项深度生存检（农田/冰雪/信标/湖底暗井）与楼梯分面挡光、引导需求表单与 M6 色卡器、15 分钟零拆毁快捷包、自动 Diff-Crop Zoom 渲染、独立 `renoblock-plugins` 仓、`.glb`/`.obj` 3D 模型导出、内置 PI 聊天面板 + QuickJS-NG 沙盒 + 多版本物理导出器 + `.schem`/`.nbt` + `draft_component` + `plan_scratchpad` + 渐进式建筑变化动画（可禁用）与纯前端实时步骤回放 + 可选 `<150KB` MCP App 小卡片。
- **v0.2（Pillar B & 跨端扩展）**：`readonly_world_ref` 白名单流式 `.mca`/`.mcc`（1 字节不读 `DistantHorizons.sqlite` 等无关数据、回写仅对修改区块 Copy-on-Write）+ 基于 LOD/灰模体块（Massing Model）的宏观 3D 把握 + 去色/入口对齐克隆盒 70/30 变奏去重度指标 + 2D 语义/红石 X-Ray + `RBush` + 多 Agent 4 原语 + Rust 基岩外包 CLI + 外部 Showcase。
- 本地测试集补充：`temp/存档或建筑/The House`（64 栋 15×15 超平坦区块建筑，原 1.10，`建筑4/6/7` 与外部留出 `建筑5` 出自此存档）；`建筑8` 红石屋原 1.11（均已对齐 `1.21.11`）。
