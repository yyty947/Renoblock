# Renoblock 唯一主实施蓝图（`D-27` 统一收拢版 · 终极单路线）

- **状态**：**Milestone 0 + Step 5a（`v0.1a` 切片 1–3.7.2）已全部完成并冻结 WebUI**（`65/65` 单测全绿，`origin/main` 已同步至 `3785fe2`）。经 `2026-12-25` 竞品核查、`Carbon High` 挑刺与 `Helium XHigh` 双路调研，全仓旧规划已按 `D-27` 统一收拢为本文件唯一主线（**不再存在多份并行未执行计划**）。
- **核心北极星**：「活体世界演化与无损爆改工作台」——对外宣传留到终盘里程碑 E 统一发布，**对内严格按里程碑 A → E 封舱门验收**，避免底座与实验混改。
- **关联文档**：[AGENTS.md](../AGENTS.md) · [STATUS.md](STATUS.md) · [DECISIONS.md](DECISIONS.md) (`D-01`–`D-27`) · [UI_DESIGN_SYSTEM.md](UI_DESIGN_SYSTEM.md) · [ARCHITECTURE.md](ARCHITECTURE.md) · [RENOVATION_METHODOLOGY.md](RENOVATION_METHODOLOGY.md) · [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)

---

## 1. 已完成里程碑归档（锁定不动，仅作回归基线）

- ✅ **Step 0 – Step 4（Milestone 0 通关）**：`packages/contracts` 冻结、`1.21.11` 离线物理表、`nbtify`+`fflate` `.litematic` v7 无损读写、2× SSAA 渲染与自定义资源包、四档锁与 4 项基础生存检、MC `1.21.11` 200t 无头 GameTest、`建筑5` 盲选过线与跨模型基准收官。
- ✅ **Step 5a 切片 1 – 3.7.2（`v0.1a` 核心引擎与 WebUI 初版冻结）**：`19417` 多工程隔离守护服务 + 9 工具无状态 HTTP MCP + 4 份中文技法卡 + Fluent UI v9.75 WinUI 3 WebGL2 工作台（平滑光照/斜向流水/真双箱子/全局资源包/铁轨松绑/WASD 漫游/透视聚焦/AI 施工轻锁/`impeccable` 0 告警）。WebUI 保持冻结直至里程碑 E 统一解冻收口。

---

## 2. 唯一活跃主线（里程碑 A → E）

| 里程碑 | 目标与硬范围 | 核心交付物与开源轮子 | 内部封板验收标准（不达标不进下一阶段） |
|---|---|---|---|
| **里程碑 A**<br>*(1 天 · 内部底盘封桩)* | 完成 `v0.1a` 切片 4 最小封板：单包 `renoblock` `npm pack` 洁净机安装启动 + `1.21.11` 200t GameTest 回归 + 打内部回归基线 `git tag`（**不做公开宣传**） | 根/单包发布脚本、`v0.1a-baseline` tag、回归记录 | 洁净目录 `npm pack` 安装后 `renoblock start`/`setup`/`gametest` 与 `65/65` 单测全绿，推云端固化回归防线 |
| **里程碑 B**<br>*(3–4 天 · 强模型能力全方面摸底)* | 在外部隔离环境用旗舰（**`Neon XHigh` + `GPT-6.3 Astra`**）与可选快模型（**`DeepSeek max`**）跑 **4 组 A/B 对照探针**：<br>① **红石升级与设计上限**：4 处静默断代坏例修复 + 简/中/复 3 档自主设计（裸跑 vs 静态病灶+视觉图卡+真机断言）；<br>② **密集 `1×2` 迷宫 & 大型空壳合理内饰**：现有骨架 vs `EDF Room Graph`+`1×1` 竖井+1 格薄墙锁；手写坐标摆家具 vs GVD 禁放区+窗退界+关系约束求解器；<br>③ **稀疏大世界 & `350×15` 含 45° 斜弯铁路**：裸坐标 vs `(s,d,h)` SDF 走廊原语 + 真实 `.mca` L0/L1 免解包调色板快筛；<br>④ **考古克制度 & 动态多分支提案**（2 小时轻量实测） | 《强模型能力边界与工具降耗白皮书》（实测成功率、Token/轮次降幅、失败归因、自由设计 vs 宏模块分水岭） | 每组探针产出量化对照表与 Go/Kill 裁决，明确哪些直接交给模型、哪些下沉确定性工具/锁/宏模块，再冻死里程碑 C/D 契约 |
| **里程碑 C**<br>*(底座解耦 + `/swarm` 批量并行周)* | **主线程先串行解耦**：抽离全仓 36 处 `1.21.11/4671` 硬编码为 `VersionedPhysicsRegistry`，冻死通用 **`DimensionId` (`namespace:path`) + 动态 `DimensionEnvProfile`**（原生通吃主世界/下界/末地/Mod 维度与 2027 第四维度 **The Sift 筛界**）与 `26.1` `dimensions/<ns>/<dim>/` 路径解析。<br>**随后 `/swarm` 并行批量生产**：<br>① **5 代 `.mca` 安全 Copy-on-Write 读写**（`1.14–1.15` / `1.16–1.17` / `1.18–20.4` / `1.20.5–21.11` / `26.1+`；纯 TS `nbtify`+`fflate`，含位打包断代、`.mcc` `0x80`、`entities/`、`poi/`、`session.lock`、`Heightmaps`/清 `isLightOn`、未改 BE/战利品箱原字节零重编）；<br>② **`1.14–26.x` 精确离线物理快照**（`1.20–26.3+` `net.minestom:data` + `1.17–1.19` `Articdive/ArticData` + `1.14–1.16` 反向投影补丁）+ `.schem`/`.nbt` 编解码；<br>③ **Mod Tier 1**：按 MIT 择优移植 `deepslate` `BlockDefinition`/`BlockModel`（~400 行并补 `uvlock`）渲染本地 `mods/*.jar` + 红锁无损透传 NBT + 装饰 Mod 块手动解锁；<br>④ **Tauri v2 极薄桌面壳**（复用现有 `19417` Daemon + 官方 `window-vibrancy` / `plugin-dialog` / `plugin-updater` / `plugin-shell` + `stdin.close` 防孤儿）+ 其余 4 项深度生存体检 | 多版本快照包、`packages/io` 多格式/5 代 `.mca` 模块、Mod Tier 1 静态模型器、Tauri v2 安装包 | 5 代 `.mca` 合成与真实存档往返真机开档零坏档/零丢实体/零黑影；Tauri Win11 Mica / Win10 Acrylic 启动与退出无孤儿进程；特性分支日推云端、绿灯合入 `main` |
| **里程碑 D**<br>*(四大核心护城河逐一闭环，按里程碑 B 实测数据落位)* | ① **稀疏生存大世界 & 长走廊**：L0 元数据（`hasVanillaStructure` 标而不删）+ L1 免解包 `Palette` 快筛 → 2D 聚落关系图 + 地形水系；`1000×9` 含 45° 斜弯铁路走铁轨红锁 + `(s,d,h)` SDF 带状路基 + 自动分段避障桥墩（32–64 格分组）；超大存档按需挂 Rust `fastanvil`+`fastnbt`（补 `.mcc` 与目录路由）；<br>② **密集创造巨构、空壳内饰 & 一键生存可居化**：`16³` 稀疏流式 EDF Room Graph（含 `1×1` 竖井、剔假空腔）+ **`SHARED_1BLOCK_PARTITION` 1 格薄墙锁** + 空壳合理内饰求解器（GVD 通行区+窗退界）+ 创造奇观一键生存可居化（隐形防刷怪补光+核心生活舱）+ 烂尾背面/地基补完；<br>③ **老红石升级与双锚点真机契约验货**：Top 5/10 静默断代静态扫描器（含 `1.21.9` 出生点常加载移除、`1.16` 孤立粉等）+ 版本变更视觉图卡 + 突破 `48³` 上限的 `.mca` 裁剪子世界 `RedstoneTestContract` 真机验货（`1.21.11` Java 21 + `26.1` Java 25，按需接 `fabric-carpet` 补 `1.14–1.21.4` 与假人/加速）+ 简单自由设计/中复杂预验证宏模块；<br>④ **游玩动力、千人千面 & 粗粒度多 Agent**：客观《世界编年事实表》+ 3–5 题克制确认 + **Agent 动态生成 2–3 条演化方向** + 版本玩法锚点（乐魂空中停泊站、合成器工坊、1 小时微切片任务单与玩家留白位）；单 Agent 全稳态后再开**跨聚落/跨街区/车站区间粗粒度多 Agent 空间租约**（与 `draft_component`/`smoothSkirt` 视 B 实测收益决定合入） | 四大护城河完整 MCP 工具、表征引擎与中文 `SKILL.md` / 技法卡扩充 | 真实老生存存档、密集创造巨构、空壳城堡与含 45° 斜弯铁路均跑通端到端真机零坏档验收，Token 降耗符合里程碑 B 目标 |
| **里程碑 E**<br>*(终盘 WebUI 统一收口、总验与公开首秀)* | 一次性解冻 `packages/web`，按 [UI_DESIGN_SYSTEM.md §9](UI_DESIGN_SYSTEM.md) 落地 **5 层防眼晕 + 高发现度 UX**（自适应主屏、开场 3 张推荐起点卡、数据驱动主动发现胶囊、3 档认知深度抽屉 + `Ctrl+K`、`driver.js` 3 步导览、`mediabunny`+`modern-gif` 前后对比视频/动图导出、2D 世界/地下红石 X-Ray 视图与小巧思积木）；跨版本真实存档终盘全链路验收 + 决定公开宣传片与发版 | 正式版桌面安装包、重写后的 [README.md](../README.md)、真实对比案例与发版片 | 新手 30 秒上手无眼晕，跨版本真实老存档 CoW 回写与生存施工单全链路零回归，正式公开发布 |

---

## 3. 旧计划遗留项统一处置表（零悬空、零多份并存）

| 原旧文档中的未执行项 | 统一处置归属 |
|---|---|
| Step 5a 切片 4（`npm pack` / GameTest / 回归） | → **里程碑 A**（内部封桩，不发宣传） |
| 4 项次要生存体检、楼梯分面挡光、15 分钟零拆毁快捷包、防删检查点刷绿审计 | → **里程碑 C/D** 随底座与体检一并收口 |
| `v0.1b` 单建筑 `.mca`、Tauri v2、多版本快照、`.schem`/`.nbt`、`block-model-solver`、Mod 静态渲染 | → **里程碑 C**（由 `/swarm` 批量并行完成） |
| `D-26` `v0.2` 大世界、稀疏聚落、长铁路、多 Agent、红石升级与验货 | → **里程碑 D**（经 `D-27` 校准重构，砍掉无上限复杂红石盲造） |
| 新手引导、对比导出、小巧思体验与防眼晕 UX | → **里程碑 E**（终盘一次性解冻 WebUI 收口） |
| **正式归入 `Post-v1.0 远期冰柜`（当前不投入）** | RPG/解密/跑酷专项地图模式、剪影/4 阶明度图与剩余 5 类低频 BE 代理、`.glb`/`.obj` 导出、可选 Hook 插件、`QuickJS-NG` 第三方脚本沙盒、基岩版 Rust CLI、Python SDK、外部 Showcase（`TuffViewer`/`Chunky`/`BlueMap`）、OptiFine CTM |
| **永久排除（不再反复讨论）** | 内置 PI 聊天面板/自建 Agent Harness（`D-22`）、跨版本存档/蓝图升级器（`D-02`）、**Mod Tier 2 功能机械动力学改写**（`D-27`） |

---

## 4. 并行开发与 Git 云端同步铁律

1. **先冻接口再放 `/swarm`**：全仓 36 处单版本耦合解耦、`packages/contracts` 契约与 `DimensionId` 由主线程串行锁死后，才允许 `/swarm` 多 Worker 分目录并行；并行 Worker 严禁碰根 `package.json`、`tsconfig.json`、`THIRD_PARTY_NOTICES.md` 与 `docs/STATUS.md`。
2. **100% 确定性与单变量对照**：算法全仓禁 `Math.random()`；摸底与调优严守 A/B 单变量对照与盲测隔离。
3. **Git 小步常推云端**：每完成一个编测全绿的里程碑/切片或每次收工前必须推送远端；探索与大底座重构走特性分支日推云端，验收绿灯再合入 `main`。
