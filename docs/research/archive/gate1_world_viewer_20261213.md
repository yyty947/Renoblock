# Minecraft 存档 / 地图查看器与泛存档工具 · Gate 1 快速排雷报告（分支隔离调研）

- **调研时间**：2026-12-13 02:02 – 02:11（约 9 分钟，严格遵守 `indie-demand-research` Gate 1 预算）
- **隔离位置**：`temp/alternative_product_research/gate1_world_viewer_20261213.md`（不触碰主对话任何源码或产物）
- **访问限制说明**：本轮通过公开检索 + 直接抓取 GitHub 仓库页核实活跃度与功能清单；未实际构造损坏 LevelDB 存档去逐一压力测试 `BedrockMap` / `Bedrock Toolchest v3` / `Itsme64 World Fixer` 的容错边界（留待确认后在 Gate 2 核实）。

---

## 一、核心提问实查：`Blocktopograph` 活跃分支与 Android 端真相

1. **挂 `Blocktopograph` 名号的分支现状**：
   - `YiShengJunn/blocktopograph`：0 star，1.20+ 仍停留在 `_Processing_`（2024 截图），未成气候；
   - `Blocktopograph/Blocktopograph`（Rust + Tauri 重写）：仅 2 次提交，停留在 README 蓝图阶段。
2. **真正的隐形开源强敌已成型**：
   - **[`bedrock-dev/BedrockMap`](https://github.com/bedrock-dev/BedrockMap)**（AGPL-3.0，**437 次提交**，2026-12-10 仍在活跃更新）：C++20 + Qt 6 / Qt Quick，支持 **1.2 至 1.21+ 全版本基岩存档**（含 `-64..320` 新高度），提供 **Windows 10+、原生 Android 9+ (`arm64-v8a`) APK 及 WebAssembly 浏览器版**，覆盖多维度 2D 地图/群系、区块检查/删除/跨档复制粘贴、NBT 编辑、`.mcstructure` 3D 体素预览与 GLB 导出，附带 `README.zh-CN.md`。
3. **Android 13–15 系统级权限死墙**：
   - Google Scoped Storage 阻断第三方 App 直接访问 `Android/data/com.mojang.minecraftpe`，且新版基岩版常默认/锁入隐藏的“应用程序（Application）”内部存储；普通安卓玩家无 Shizuku / PC ADB / Realms / 导出包根本无法读取存档，结构性压扁了大众移动端查看器装机量。

---

## 二、Gate 1 通过排雷的 1 个窄切口（【允许立项】——仅限开源口碑/低频救急工具）

### 候选 C：跨基岩版（LevelDB / `.mcworld`）+ Java 版的“零命令行可视坏档急诊与资产抢救箱”（Open-Source Save Doctor GUI）

- **目标人群与一次完整任务**：存档损坏打不开、进服/进图即因崩溃实体闪退、或基岩版 LevelDB 损坏的 MC 玩家与小型服主。拖入损坏存档文件夹/`.mcworld`（可附 Java `crash-report.txt`）→ 自动创建只读安全备份 → 诊断损坏的 LevelDB Key / 坏 `level.dat` / 崩溃实体与异常实体堆叠热区 / 卡死玩家坐标 → 图形化外科手术级隔离坏数据，或从死档中把完好建筑区块与玩家背包/箱子资产无损抢救迁移至新世界，全程一键可回滚。
- **开始/截止/实际用时、访问限制**：2026-12-13 02:02–02:11（约 9 分钟）；未实测现有工具对真实损坏 LevelDB 的容错边界。

1. **AI/宿主之外的交付是什么？**
   - Mojang 魔改二进制 LevelDB（Zlib/Zstd、坏 Manifest/SSTable 恢复、SubChunk v8/v9）与 Java `.mca`/NBT 底层解析、自动崩溃日志坐标定位、事务备份与外科手术级坏键清除/幸存资产迁移——通用 LLM/Agent 无法直接稳定处理二进制数据库恢复与图形化区块隔离。
2. **不买广告的流量宿主、任务词、进入方式及规则限制**：
   - 高紧急搜索意图长尾词（`minecraft bedrock corrupted world repair free`、`fix corrupted mcworld`、`free alternative to Universal Minecraft Tool`）+ GitHub 开源仓库 + `r/MCPE` / `r/MinecraftBedrockers` / `r/MinecraftHelp` 实测救档案例自然分享（零 AI 污名，无社区封禁风险）。
3. **最强免费/付费替代的优势、缺口与迁移理由线索**：
   - 基岩版开源修复工具 **`mcberepair`** 为纯 C++ 命令行，需用户自编译（CMake/vcpkg）且操作失误直接毁档，对普通玩家门槛过高；
   - 唯一友好图形化商业竞品 **`Universal Minecraft Tool (UMT)`** 收费 **\$15/月** 且仅支持 Windows；
   - Java 端虽有免费游戏内 Mod **`Neruina`**（拦截崩溃实体）和 CLI **`Minecraft-Region-Fixer`**，但缺少跨端、离线、免装 Mod 的统一可视化急诊与资产抢救流。
- **核心风险限制**：极低频救急刚需——非常适合做 **GitHub 高口碑开源工具**，但商业订阅复购极弱；且 Gate 2 必须先实测 `BedrockMap`、`Bedrock Toolchest v3`、`Block-Workbench`、`Itsme64 World Fixer` 在真坏档场景的真实缺口。
- **裁决**：**【允许立项】**（仅申请进入 Gate 2 靶向取证与真坏档竞品实测）。

---

## 三、本轮直接排除的 4 个存档方向（【就地处死】及死因）

| 被排除方向 | 裁决与一句话死因 | 检索实证依据（2026-12-13） |
|---|---|---|
| **1. Android 端基岩版 1.18–1.21+ 地图查看器（替代 `Blocktopograph`）** | **【就地处死】** 已有活跃开源强竞品 `BedrockMap` 原生覆盖 Android，且 Android 13–15 作用域存储封锁普通玩家直读存档。 | `bedrock-dev/BedrockMap`（437 次提交、2026-12 活跃、Android 9+ arm64 + 1.2–1.21+）；Android 13–15 `Android/data` 权限锁与内部 Application 存储限制。 |
| **2. 桌面端 2D 地图查看器 & 基岩版区块剪枝器** | **【就地处死】** 免费极速开源/桌面竞品高度密集，无迁移缺口。 | `uNmINeD`、`BedrockMap`、`Bedrock Toolchest v3`（免费、1 秒开 GB 级 1.21–26.0+ 存档）、`FoxyNoTail MCBE Prune Tool`、`MCA Selector`、`Chunker`、`MinedMap`、`Amulet`。 |
| **3. Java 崩溃实体游戏内修复 / 卡顿热力图** | **【就地处死】** 免费开源 Mod 生态已极其成熟。 | `Neruina`（自动拦截并交互清理崩溃实体）、`Spark`、`Carpet Mod`、Forge/NeoForge 原生 `removeErroringEntities=true`。 |
| **4. 独立离线“搜箱子/潜影盒/物品”工具** | **【就地处死】** Java 端已有离线与游戏内免费工具，基岩端属地图编辑器单点功能，本轮无法证明独立产品迁移缺口。 | `MatthiasMann/MCWorldInspector`（离线 Java 搜箱子）、`ChestIndex` / `ItemFinderV2` / `ChestSearch`（免费 Mod）、`BedrockMap` / `Bedrock Toolchest v3`（基岩 NBT/实体查看）。 |

---

## 四、强制人机断点（Gate 1 结束）

按规程在此停下，等待用户明确确认是否对 **候选 C** 启动 Gate 2 靶向取证，或切换至其他方向继续 Gate 1 排雷。
