# Renoblock 架构设计文档（Architecture Specification v0.5）

- **状态**：已完成 Q1–Q10 决策、双对抗性评审、Stage 0.5 建筑理解深研、Step 0 识图体检收尾、`D-14` 战略校准与 **`D-15` 开工前压力测试及三路调研校准定稿**；正式定名 **Renoblock** 并采用 **`GPL-3.0`** 协议，实施蓝图见 [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md)（准备启动 Step 1）
- **日期**：2026-12-16
- **关联底稿**：[交接总纲](research/NEW_PROJECT_HANDOFF.md) · [PI 运行时复用指南](research/PI_RUNTIME_SHARING_GUIDE.md) · [外部对抗性评审](ARCHITECTURE_REVIEW_20261213.md) · [Gate 3 成本与评测方案](GATE3_COST_AND_EVAL_PLAN.md) · [第三方开源声明](../THIRD_PARTY_NOTICES.md)

---

## 1. 产品定位与双支柱差异化总览（v0.4）

Renoblock（`renovate + block`，原内部代号 Renovox）是一款 **GPL-3.0** 开源、**玩家全权掌控**的 Minecraft 既有建筑与老存档现代化翻新工作台：
- **反“AI 黑盒拆了重盖”，聚焦两大难以被短期追上的差异化支柱**：
  - **Pillar A（M0 + v0.1 口碑护城河）——老生存存档翻新完真正能长久玩下去**：确定性红/黄/绿物理锁 + 实体（含 `1.21.5+ block_pos`）与容器 100% 无损防暴毙体检 + 玩家手动开关生存方块过滤/高难块软降权 + 玩家资源包真渲染（OKLab）+ 按栋/按部位独立退回与零浪费施工单；
  - **Pillar B（v0.2 技术护城河 · M0 仅轻预留）——`2000×2000+` 超大创造城市群与多 Agent 协同**：多核流式 `.mca`/`.mcc` → 2D 语义与地下红石 X-Ray 瓦片地图 → 按需 `<=192³` 3D 精修 + `RBush` 不规则建筑批贴 + 动脉先冻/独占 3D 空间租约/稀疏 `.vpatch`/共享黑板 MCP 原语。
- **核心设计信条**：
  1. **不自造跨版本世界/蓝图升级器**：1.14–26.x 现代蓝图按**输入文件自身版本**原地同版本无损翻新（锁死该版本方块白名单）；1.12 及以前远古 `.schematic` 与旧存档外包/引导至 `Chunker` / `je2be` / `Harusarri` 与游戏内 3 步无损教程，彻底甩掉历史 DFU 兼容与跨 1.20.5 清空箱子的雷区；
  2. **画面与结构分离，供给而非死模板**：给 AI 拆开喂“大字零叠字 `2×2` 诊断卡 + 100% 纯程序自动硬事实骨架 JSON”与 L1/L2/L3 分级规则，兼顾前沿旗舰上限与快模型稳定性；
  3. **不强猜模糊边界**：生存方块过滤、亮度底线、箱子挪位、人工造景归属、黄灯红石边界一律提供清晰默认策略 + 玩家一键覆写。

### 核心架构锁定表

| 维度 | 最终锁定方案（已吸收双评审、Step 0 与 2026-12-16 战略校准） |
|---|---|
| **产品形态** | **Pattern B（本地伴生 3D 工作台守护进程）**：本地 Daemon 提供浏览器 WebGL 3D 视口（资源包/框选/涂锁/生存开关与 3D 吸管/按组审阅/拉帘对比/内置 PI），同时暴露 **`<10` 个无状态标准 MCP（适配 `MCP 2026-07-28` + `CVE-2025-66414`）**与 CLI `--json` + `SKILL.md`，零 ToS 风险联动原版 Claude Code / Codex / Antigravity / Cursor；首期不打包 Tauri/Electron |
| **版本与格式边界** | **同版本无损精修（Java 为 v0.1 唯一物理核；契约轻预留基岩 `edition`/`versionId`）**：按输入 `DataVersion` 加载离线随包 `misode/mcmeta` 白名单 + **`net.minestom:data` 物理谓词快照（M0 1A 路线；v0.1b 补 Java 导出器）**同版无损导出；**M0 死锁 `1.21.11`（`DataVersion 4671`）`.litematic` v7**；**v0.1b 扩展 `.schem`/`.nbt`**；底包基于 **`nbtify`（MIT）+ `fflate`（MIT）**（补串联 GZip 与解压熔断）；v0.2+ 增 `.mca`/`.mcc`（相对地表 `DTM` 多高度层扫描）与基岩外包 Rust **`BE-Community-Dev/bedrock-leveldb` + `bedrock-world`** 单文件 CLI |
| **语言栈与协议** | **`packages/core` 100% 纯 TypeScript / Node.js（普通玩家免装 Python/编译链）**；仓库采用 **`GPL-3.0`**（同步维护 `THIRD_PARTY_NOTICES.md`，仍坚持净室自研且禁用闭源/ARR）；Python SDK 后置至 v0.2 |
| **内置 PI 与安全** | 内置 BYOK 基于 **`@earendil-works/pi-agent-core` + `@earendil-works/pi-ai`**（v0.1b 接入面板；v0.1a 先主攻原生 Agent 订阅 + 极薄 3D 审阅台）；文件读写/搜索用内置结构化工具 + 预编译 Rust **`@vscode/ripgrep`**；v0.1b 对外脚本执行接入 **`@jitl/quickjs-ng-wasmfile-release-sync`（MIT）+ 16K `Int32Array` 批量指令缓冲**（Host 用 `stripTypeScriptTypes({ mode: "transform" })`，M0 本地先走 Node 子进程）；Daemon 严格绑定 `127.0.0.1` + `Host`/`Origin` 校验 + 隔离工作区 + 仅暴露脱敏元数据（`isNonEmpty`/`hasSignText` + 原版物品大类桶分布，绝不吐告示牌原文）+ 彻底移除 CLI 改锁后门 + 4 阶段 `StageReceipt` |
| **渲染与资源包** | 彻底弃用 `headless-gl`，统一浏览器 WebGL 通道（在线 FBO / 离线 `playwright-core`）；**全线不扫本地游戏目录 Jar**：原版贴图由 M0 Step 2 起直接经 Mojang 官方源或 BMCLAPI 现下抽壳缓存并立删 `.jar`；支持 `.zip` 与文件夹版自定义资源包（同版原版贴图自动兜底、过滤 `*_e.png`）；`deepslate` 采用 3 层零着色器切法（单张 `4096²` CPU 图集 + `fast-png` OKLab + 45 行 AO + M0 5 类高频代理 + `cutY` 室内剖切 + **全最近邻放大 2D“原版 vs 资源包”高频方块并排对照图**与按 ID 查图 `inspect_pack_blocks`；剪影/4 阶明度与其余 5 代理延后至 v0.1b；夜景暖光/暗点红框/拉帘对比进 v0.1a） |
| **看房与编辑闭环** | **折叠式硬事实索引（6-邻接保守中性聚类 + 4 格受限人工走廊地下 BFS + 普通未明小构造不提前冻结、归独立可撤回组）+ 按需轻探针（`probe_region` 限 5 次/`trace_network`/`inspect_pack_blocks`）** + 大字零重叠视图与 `cutY` 剖切 + 资源包 `visualDrift` 1 句识包确认；L1/L2/L3 分级规则；5 层纯 TS API（三态 `writePolicy` + `recladAndExtendRoof` + 可选安全补灯，原语不限制强模型自由手写）+ 试退重物化复核；单栋单请求（DeepSeek `max_output_tokens >= 32000`），改参数整份重编译 |
| **红石、实体与生存保护** | **红/黄/绿三色拓扑分级** + **Mod/AE2/Create 红灯防火墙（D-13）** + **非传统生电与生活动线保护**（冰道/水电梯截水牌、交易所/刷铁机视线活板门、门厅潜影盒卸货区与下界门防漏怪）+ **原房已有材保底 + 手动生存进度档 & `Recycle-First` 就地回收** + **普通实体 100% 无损（`1.21.5+ block_pos`）** + **26 邻接防悬空** + **通行/人体工学按 `Build Profile` 分级**（创造巨构仅提醒豁免装饰空腔；生存仅硬保护原可达核心生活动线） |
| **建筑画像与分割** | 内置可覆写 **`Build Profile`**（玩家先定用途：`Survival Base` / `Creative Landmark`）；M0 聚焦单栋清晰蓝图；v0.1 四层语义分离分类与授权，提供正负种子点选微调与 `smoothSkirt` 双边滤波地形融合 |
| **审阅与撤销** | 不可变底座 + `16³` Chunked COW 有序层栈（层次 `groupId` 支持按栋/按部位独立退回）；退回前预演连带影响，绝不吞掉玩家手改（`ManualPatchGroup`） |

---

## 2. 总体系统架构（Pattern B）

```mermaid
flowchart TB
  subgraph Clients["多前端入口"]
    WebUI["浏览器 WebGL 3D 工作台\n资源包 / 选区涂锁 / 保留与改善点 / 按组审阅Diff"]
    NativeHarness["原生前沿 Harness\nClaude Code / Codex / Antigravity / Cursor"]
    BYOK["内置 PI Agent 面板\npi-agent-core + pi-ai (DeepSeek / GLM / OpenRouter)"]
  end

  subgraph Daemon["本地伴生守护进程 renoblock-daemon (127.0.0.1, Node 26+ / TS)"]
    MCP["无状态标准 MCP (<10 聚焦工具, 2026-07-28) + CLI --json"]
    Bus["串行提交区 (OCC: project_id + instance_gen + revision + op_id)\n统一撤销栈 + 独占锁防火墙 + 目标版 mcmeta 白名单"]
    Tools["内置 Agent 工具层\n结构化读写 + @vscode/ripgrep + QuickJS-NG 沙盒(v0.1) + beforeToolCall 权限闸"]
  end

  subgraph Core["packages/core (100% 纯 TypeScript, 零 Python 依赖)"]
    IR["三段无损 IR (16³ Chunked COW Uint16Array)\n区分: 未采集 / 空气 / 实块 / 刻意跳过 + Raw NBT/Entity Sidecar"]
    BKG["目标版方块知识图谱 BKG\nmcmeta (1.14-26.x) + MinestomDataGenerator + 规则补丁"]
    Ana["建筑解剖与红石三色拓扑\n粗骨架 + 墙面局部 (u,v,d) 深度 + 红/黄/绿掩码"]
    Verify["确定性验证与重算\n2-hop updateShape (保 customStateMask) + 通行/支撑/光照/流体"]
  end

  subgraph Render["packages/render (统一浏览器 WebGL 通道)"]
    RP["多资源包内存叠层\n高清完整图集 / .mcmeta首帧 / tintindex / 权重变体"]
    Deepslate["增强版 deepslate WebGL\n4邻域顶点AO + 10类BE/实体代理模型 + 双通道(素模/实材)"]
  end

  WebUI <-->|WebSocket + 会话签权| Bus
  NativeHarness <-->|stdio/HTTP MCP 或 CLI| MCP --> Bus
  BYOK --> Tools --> Bus

  Bus --> IR
  IR <--> BKG
  IR --> Ana
  IR --> Verify
  IR --> Render
  RP --> Deepslate
```

### 2.1 权限、并发与实用安全防线
1. **三类权限严格分离**：按项目签发 `read`、`propose`、`approve`；模型（含原生 Harness 走 CLI 与内置 PI）只有只读与提交提议权，**彻底删除 CLI 修改锁掩码或关闭门禁的命令**，锁与最终导出路径仅限人类在 Web UI 确认（批准绑定差异摘要与版本，内容变更即失效）。
2. **可靠并发控制**：命令携带 `(project_id, instance_gen, base_revision, op_id, input_hash)`；锁、选区、画像、撤销均推进版本使过期快照失效；计算在后台可信计算线程完成，串行区仅做短事务校验落账，重复 `op_id` 幂等返回收据。
3. **内置 PI 高能力 + 低依赖安全（面向 Windows 普通玩家）**：
   - 导入蓝图立即拷贝至隔离工作区，**原蓝图与 `.minecraft/saves` 永远只读**；
   - 文件读取/检索收敛为内置结构化工具 + 预编译 Rust `@vscode/ripgrep`（零编译链），脚本执行优先用自带 Node（并自动探测已有 `Git Bash` / `pwsh`，避开 PS 5.1 多行引号坑）；
   - 通过 `@earendil-works/pi-agent-core` 的 `beforeToolCall` 钩子实现**工作区内放手跑、工作区外写删/联网/高危命令弹 UI 二次确认**；API Key 与批准令牌仅存主进程内存不透传子进程，子进程挂 Windows Job Objects 控进程树与超时；
   - **间接提示词注入防护**：仅向模型暴露脱敏元数据（箱子/熔炉 `isNonEmpty`/`filledSlots`、告示牌 `hasSignText` 与实体坐标/依附面），默认彻底屏蔽外部蓝图中的告示牌原文、成书内容、箱子/物品 `CustomName`、子区域非白名单字符、资源包自由文本及参考图嵌入文字。

---

## 3. 同版本无损 IR、三类交付与层栈重物化

### 3.1 同版本策略与格式处理细节
- **不做跨版本升级器**：
  - 导入 **1.14–26.x** `.litematic` / `.schem` (v2/v3) / `.nbt` 时，读取其 `DataVersion`，锁定对应版本的 `misode/mcmeta` 方块注册表白名单（并自动适配版本规则，如 `<=1.17` 刷怪光照 `>= 8`、`>=1.18` 光照 `>= 1`），翻新后按**同一 `DataVersion`** 导出，100% 原样保活所有容器物品与实体 NBT；同时在界面提供升级到更高版本（如 1.21+）的外部工具链接（[masa.harusarri.kr](https://masa.harusarri.kr/)、[Bloxelizer](https://bloxelizer.com/)）与 3 步无损教程。
  - 导入 **1.12 及以前 `.schematic`** 或旧存档时，直接弹出引导卡，指引玩家先用高版本游戏打开存档、[Chunker](https://chunker.app/) 或“游戏内 WorldEdit 粘贴 + Litematica 重存”转成目标现代版本再翻新。
- **二进制读写铁律（修补双评审指出的全部暗礁）**：
  - **四态体素语义**：IR 严格区分 `UNSET（未采集/裁框外）`、`AIR（明确空气）`、`BLOCK（明确实块）`、`SKIP（刻意跳过）`，防止多区域间空白误导出为空气删掉桥或周边；
  - **Header Peek 防白屏与 Litematica 原位 1:1 投影对齐**：解包位流前先读文件头尺寸，若 `>256³` 或超 200 万体素先弹窗提醒；IR 记录原蓝图坐标系与外扩负向偏移 `originalFrame.negativeShift`，当挑檐或包柱向 `-X/-Z` 外扩 1 格时自动写入 `Region.Position = originalPosition + negativeShift`，**保证回游戏在原坐标叠回老房时所有未改墙与箱子 1:1 严丝合缝零红框**；
  - **`.litematic`**：正确处理反向框选负尺寸（末端 `起点 + 尺寸 - sign(尺寸)`）、跨 64-bit 边界 `BigInt` 紧凑位打包、块/BE 相对最小角而实体相对第一角双精度坐标，以及 `PendingBlockTicks`/`PendingFluidTicks` 保留；
  - **Java NBT 与流式安全（`nbtify` + `fflate`）**：基于 `Offroaders123/NBTify`（MIT）保留精确 NBT 数值类型并兼容未来基岩小端 NBT，外层基于 `fflate`（MIT）补齐**串联多段 GZip 成员**与流式解压字节上限熔断；规范化挂画/展示框双坐标（同时兼容 `1.21.5+` `block_pos`/`sleeping_pos`/`home_pos`/`bound_pos` 与旧版 `TileX/Y/Z`，及偶数画幅 `facing.rotateYCCW()` 偏移）；**导入 → 渲染 → 导出全链路必跑非对称构件手性/左右镜像回归单测**，封死坐标系翻折暗坑。

### 3.2 三种交付边界（杜绝“时间差覆盖吞物品”）
每次导出明确标明目标版本、格式、是否写空气、是否含实体、原点偏移说明及删除/覆盖/跳过坐标，并严格区分：
1. **投影与人工施工（v0.1a 默认主推）**：默认输出**原位对齐的完整翻新 `.litematic` 投影**（自动归一化树叶 `distance`/误带 `powered=true` 等瞬态状态，消灭 Litematica 满屏橙框假缺料；且支持按 `groupId` 任意勾选单部位导出）+ 变更分层图 + **可选纯程序筛选的“零拆毁 15 分钟快捷包”按钮**（仅筛出原地去皮/涂蜡与 `air_only` 外挂增补件，不限制完整翻新尺度）+ **按部位拆分的生存施工单**（`.csv` 与 `.md` 双格式，拆分 ① `先拆除块` 含含水/塌方隐患标、② `免拆原地工具转换块` 如去皮/拍路/涂蜡、③ 开启 **`Recycle-First` 就地回收折算**后按潜影盒打包的 `净带进场材料单`），玩家在游戏里对照建造，**绝对不吞箱子新物品**；
2. **新空地重建**：导出完整结构副本供粘贴至新空地，经指定版本与粘贴器选项校验；
3. **覆盖现有建筑（v0.2）**：仅当未来执行端可读取现场并核对原箱子/方块未发生时间差变动时，才允许只写授权差量并留回滚副本；否则自动降级为投影模式。

### 3.3 `16³` 分块层栈重物化与安全退回
- 采用 **`16×16×16` 分块调色板 `Uint16Array` 写时复制（Chunked COW）** 存储 `BaseVolume` 与各 `groupId` 层，纯空气或单色 `16³` 区块压缩为单值 `Section(uniform)` 零数组占用，附带 `4×4×4` 占用位掩码（`Uint32×2`）加速 3D 拾取与通道检测，未改动区块零拷贝共享内存；并支持轻量 **命名方案分支（`Branch`）**，方便对同一栋老房并行试跑两套翻新方案（如微创 vs 大改）秒切对比。
- **不可变底座快照 + 纯函数重物化 + 原房旧伤豁免**：导入期一次冻结 `BaseAnalysisSnapshot`（含 `customStateMask`、`redstoneTriMask`、骨架真值及 **`baseDefectFingerprint` 原房既有缺陷指纹**）；每个 `groupId` 只存纯意图差量 `IntentPatch`（绝不存 `updateShape` 副作用），开关任意组或叠加 `ManualPatchGroup` 时调用无状态纯函数 `materialize()` 重算（40 个 `16³` 区块 `<15ms`），**2-hop 变化队列 `updateShape` 硬夹断绝不修改 `RED | YELLOW | CUSTOM_STATE` 及侦测器观察面**（叠放 `WallBlock` 从高到低级联、暂清 `waterlogged` 防误触水流），且支持 5 行属性域适配器向下兼容 `1.14–1.15` 石墙 `true|false` 枚举。
- **轻量几何与生存快检（`Verify` 补充硬门禁）**：在通行/支撑/光照/流体校验之外，单次区块网格 BFS 拦截 AI 高频硬伤——① **26 邻接**孤立单格与未落地悬空岛（彻底消除把金字塔楼梯屋顶误报成悬空簇，6 邻接仅用于斜顶实心底衬与斜撑连续性）；② **竖向叠放同向半砖缝**；③ **含 `waterlogged` 块的流体连通体分裂**；④ **生存可玩性体检（`auditSurvival`）**：M0 落 4 项刚需（Class C 创造块拦截与新叶 `persistent="true"`、箱盖 `isRedstoneConductor` + 悬挂物前后双查、80 行纯 TS 3D BFS `blockLight` 刷怪检、26 邻接防悬空），v0.1 补齐村民 24 挤压/POI、农田 `9×9` 含水、岩浆/避雷针火灾盒、冰雪融化、信标 `tinted_glass` 与铜氧化警告。校验报告 `05_verify_report.json` 强制拆分 **`offline_checks`（按 `(ruleId, posKey, causeSignature)` 区分 `new_regressions` vs `inherited_warnings`）** 与 **`live_mc_verified`**。
- **退回前预演与手改保护**：每个 `groupId` 按确定性声明序重物化，普通未明绿灯小构造的清理改动自动归入独立 `misc/cleanup` 组，玩家手工涂改独立存于 `ManualPatchGroup`。试关某组（如“退回屋顶”或“撤回小构造清理”）时，**直接试退后重跑 `materialize()` 并对保留组写入区做局部支撑/生存/通行/光照复核**，弹窗明确展示连带影响（绝不自动吞掉手改），供用户选 `取消` / `连带一起退` / `保留手改并另提修补`。

---

## 4. 红石三色拓扑分级、建筑画像与分割

### 4.1 红石红/黄/绿三色分级（取代易漏的 6 元组）
静态图遍历按 Java 原版传导与碰撞拓扑把体素分为三色，在 3D 视口透明高亮并悬停直译原因（常见建筑约 70%–90% 外立面与屋顶为绿灯）：
- 🔴 **红灯锁死（红石本体 + 强依赖支撑/传导件，严禁改写）**：
  - 全部红石与机械元件（粉、中继器、比较器、火把、侦测器、活塞、漏斗、投掷/发射器、合成器、铜灯、标靶、音符盒、幽匿感测体、铁轨、开关、被读容器/讲台/展示框）；
  - 强依赖拓扑：承载粉/铁轨/踏板的底托、附着块、强/弱充能传导块、比较器隔墙读容器的中介块、爬坡单向二极管块、活塞/发射/投掷器上方 **QC 准连接区及 6 邻域**、侦测器观察面与输出面、音符盒底材（`y-1`）与上方空气、活塞沿推拉轴整条推动链（上限 12 格）及黏液/蜂蜜块 6 邻接连通域与空腔。
- 🟡 **黄灯警戒（紧贴机关但不直接导电的被动外壳，默认锁定）**：
  - 紧贴黏液/蜂蜜块的防粘止停块（黑曜石/箱子/熔炉/带釉陶瓦）、低处爬坡红石斜上方防截断空位、挡水/挡岩浆壳、幽匿感测体周围隔音羊毛与避免误引入的紫水晶共振块、箱子上方防堵格与潜影盒朝向 0.5 格碰撞盒。
  - **处理策略**：默认冻结不原地换芯；外墙美化优先在黄/红区**外侧另贴 1 格薄外框**（重查遮挡与流体），或悬停明示风险由玩家按需放行。
- 🟢 **绿灯放手改**：以上影响域之外的纯装饰外墙、柱框、屋顶与窗洞，AI 可自由换材、加厚与重塑。
- 🟠 **实心换皮档（`RESKIN_SOLID_ONLY`，D-16 Phase B 升级）**：针对 1 格厚外墙内侧贴挂画/告示牌/红石支撑传导块或挡水实心壳的场景，拆出仅允许在严格 **`INERT_SOLID_CONDUCTOR` 纯惰性实心块白名单**内原地换皮的中间档（严禁删空或改非实心/功能块，绝不放行侦测器观察面、音符盒底材与贴黏液防粘块），避免外立面因红锁变成斑点狗，交付前以 Java 21 官方无头 GameTest 200-tick 实机仿真兜底。
- *(其他功能站如附魔台按 `#enchantment_power_provider` 书架与 `#enchantment_power_transmitter` 有效对逐个校验；**Mod 方块与强机械 Mod 防火墙（D-13）**：所有非 `minecraft:*` 方块默认🔴红灯硬锁并 100% 透传 NBT，带 NBT / 科技命名空间（`create`/`ae2`/`mekanism` 等）及 `create:super_glue` 等实体粘合包围盒自动外扩 1 格🟡黄灯缓冲，3D 视口支持一键框锁整片机房，外围绿灯建筑壳照常翻新；AI 默认仅用原版方块施工，v0.2 才按需开放经 `mods/*.jar` 校验的静态装饰 Mod 块与“一键去 Mod”开关。)*

### 4.2 建筑画像（`Build Profile`）与“语义/权限解耦”分割
- **用途先于体量（含创造巨构空腔豁免与 v0.1a `ZoneIntentRule` 框选预设）**：由玩家明确选择用途（`Survival Base` / `Creative Landmark`），体量只切换渲染与分块策略（避免生存屋多框一片山坡被误判创造模式）。**通行性与人体工学检查按用途严格分级**：① 任何原房本来就不可达的封闭空腔天然豁免；② **`Creative Landmark`（创造巨构/城邦）将通行检查降级为非阻塞提醒（`WARNING`），允许模型因装饰空心、穹顶夹腔或造型需要主动忽略**；③ **`Survival Base`** 仅对原本从入口可达的核心生活功能点（床/主仓库/熔炉/附魔台/矿洞/铁轨）硬保护防堵死，其余楼梯撞头/门前缓坡优化给清晰建议。v0.1a 在 3D/2D 视口统一支持 **`ZoneIntentRule[]`**（框选区域或点选聚簇即可一键贴标签：3 档强度 `reskin / light_remodel / deep_rebuild`、保护现实地标 `strict / tweakable` [默认软提示、仅显式标注后走硬锁，与 `allowMove`/`allowTerrainEdit` 冲突时自动降级为 `tweakable` 并提醒，且不改动现有探索管线]、及可选 `allowMove` / `allowTerrainEdit`）。
- **四层语义与编辑权限分离**：区分“识别成什么（建筑本体 / 庭院 / 外围地形树 / 矿洞）”和“允不允许改”。过渡裙边默认仅沿可行走地表向外温和扩张，遇悬崖、水域、保护区自动止步，避免把“像庭院”直接等同于“随便铲”。
- **纯 TS 分割前置分流**：边界自然列 `<15%` 的紧框蓝图跳过 2.5D DTM 直接取地板众数；悬崖/窑洞类屋顶覆土建筑切换为 **3D 人工壳连通膨胀**；地下室从已知楼梯/门洞向外生长可走空间；前端支持**正负两次点选**（“这根是梁、那根是树”）切分贴檐树冠与承重柱。

---

## 5. 双通道看房、趁手改建工具箱与反思闭环

### 5.1 增强版 `deepslate` 渲染（3 层零着色器黑洞切法）与原版资源按需现下
- **统一浏览器 WebGL 双路径**：在线走 Workbench 独立离屏 FBO（默认 Orbit 绕中心旋转视角 + `1.62m` 眼高快捷回位 + 3D 空间图钉 `SpatialIntentPin`；加 `800ms` 超时与非黑像素检查，后台被节流或丢上下文自动无缝切换）；离线走 `playwright-core` 复用本机 Edge/Chrome 常驻单页（必传 `--enable-unsafe-swiftshader --ignore-gpu-blocklist`）；无 WebGL 环境退纯 CPU 正交切片继续结构检查。
- **3 层零图形学泥潭切法（拒绝多页高清图集 Shader 与重型自定义管线）**：
  1. **R1 纯 2D CPU 按需图集预处理层（零 WebGL 改造）**：单栋建筑及候选材仅用 80–300 张独立贴图，用 `potpack` 打包进**单张 `4096×4096` 图集**即可 100% 装下 `128×128` 高清资源包（解决 `TextureAtlas.fromBlobs` `16×16` 截断）；`.png.mcmeta` 首帧裁切、`alphaBleed` 透明边缘补色、以及资源包群系 `tintindex` 染色**全在 CPU 2D 像素上预乘生成**；通过 **2× 超采样渲染下采样**消除远景栅栏/树叶黑边与消融，无需重写复杂 WebGL Mipmap 着色器。
  2. **R2 极薄 `deepslate` 几何层**：仅在构网处补 ~45 行原版 **4 邻域顶点 AO + 四角对角线翻转防黑边锯齿**、关闭 `useInvisibleBlockBuffer`（省 ~549 MiB 空气线框）、开启 32-bit 索引并按 `16³` 脏块分批构网、渲染层只收独立副本防篡改 `BlockState`；**10 类高频 BE（箱/床/告示牌/潜影盒/旗帜/头颅/陶罐）与挂画/展示框/盔甲架统一表达为合成原版 JSON 方块模型**，零自定义 VBO 管线。
  3. **R3 诊断卡后处理与独立锁叠层**：语义素模直接切换“6 色纯色图集”（零新着色器）；黑白剪影与 4 阶明度图用 15 行纯 TS 后处理前一遍 FBO 像素数组；红/黄/绿锁框用第二遍 `gl.depthMask(false)` 绘制杜绝深度穿帮。
- **原版贴图零分发 + 官方源 / BMCLAPI 按需现下（彻底放弃扫启动器空壳 Jar）**：
  - 仓库绝不存 Mojang 原版 `.png` 贴图；用户仅选择自己的游戏目录用于挑选蓝图、存档和自定义资源包；
  - **3 级资源加载**：`Tier 0` 命中本机 3–6MB 缓存 `%LOCALAPPDATA%/Renoblock/vanilla-assets/<ver>_<sha1_8>.zip` → `Tier 1` 用户主动指定的完整包/Jar（3 项探针校验，同时支持 `.zip` 与文件夹）→ `Tier 2` 缺失时弹窗由用户显式同意 Mojang EULA，经离线 `mcmeta` 表将 `DataVersion` 映射至版本 ID，直连 **Mojang 官方源 (`piston-meta`/`piston-data`) 或国内一键切换 BMCLAPI（`bmclapi2.bangbang93.com`，下载界面强制署名 + `User-Agent: Renoblock/<ver>` + 官方元数据锚定 SHA-1 校验 + 允许最多 5 跳 302）** 现下 `client.jar`，**仅白名单抽取 `assets/minecraft/` + `pack.mcmeta`（防 Zip-Slip/Zip Bomb）生成本机纯资源缓存后立即删除 `.jar`**；
  - 若离线或拒绝下载退回 CC0 纯色块，**仅允许浏览几何结构，硬拦截 AI 实材打分与自动选材**防烧钱瞎配材；
  - **Mod 方块渲染策略（M0 占位 / v0.1 静态模型）**：M0 对非 `minecraft:*` 方块统一画带命名空间标签的紫色占位盒；v0.1 直接复用同一套资源包 ZIP 解析器读取用户已选游戏目录 `mods/*.jar` 内的 `assets/<modid>/` 渲染静态建筑 Mod 方块（70%–80%），Create 旋转件 / AE2 线缆等无标准 JSON 模型的动态机械继续以带标签半透明保护盒呈现，绝不复刻 Mod 专属渲染器。

### 5.2 “画面与结构分离”的双通道看房 + 局部试材
1. **标准 `2×2` 诊断卡 + 自动构图（把画面、结构、轮廓、杂乱度彻底拆开）**：
   - 采用 **8 角点视锥反推算法 + 低分（`~160×160`）2–5 轮非空像素轮廓探针精修**自动算精确视距（解决蓝图带大片空气导致主体偏小问题，让真实建筑稳定占满画幅 ~85%–90%），固定覆盖多角度与 **`1.62m` 真实玩家眼高正门视角**，页眉仅印客观遥测（尺寸/机位/中心命中方块，无主观涂鸦）；另为**最终对比盲选封面**单独提供低俯仰角、建筑竖直线近似平行并留屋脊与前景呼吸边距的摄影机位（与找茬用的斜俯视 `2×2` 诊断卡分开）；
   - 视觉拼板统一输出 **`2×2` 诊断卡**：① **真资源包实材图**（看配色与风格）② **去贴图语义素模+AO 图**（纯色区分墙/柱/屋顶/窗洞/地面/红灯锁区 + 4/8 格边缘刻度，滤掉碎杂物专看结构）③ **纯黑白剪影图 `Silhouette`**（专抓屋顶歪斜与轮廓变化）④ **4 阶眯眼明度图 `4-Value Squint`**（模糊量化 4 档灰白，一眼揪出 Block Vomit 杂色麻点）。
2. **局部结构数据、按需轻探针与资源包最近邻对比图**：
   - 配套提供折叠式硬事实索引（6-邻接保守中性聚类 `clusters[]` + 4 格受限人工走廊 `undergroundVoids[]` + 不冻结的绿灯 `smallClusters[]`）、每片立面的局部 `(u, v, d)` 深度与 `blockedOutwardFaces` 阻塞掩码、按需 `cut_y` 分层剖面，以及有预算上限的轻探针 `probe_region(bbox)`（压缩摘要，限 `<=5` 次）与 `trace_network(pos)`；
   - 选材与资源包认知：计算资源包贴图的 **`fast-png` OKLab 色值与粗糙度惩罚**并自动比对原版贴图标记 `visualDrift`；**自动生成一张全最近邻放大（Nearest-Neighbor，像素锐利不发糊）的 2D“原版 vs 当前资源包”高频主要自然/建筑方块并排对照图**随视图发送，同时提供按方块 ID 按需查图工具 **`inspect_pack_blocks(blockIds[])`**（零 3D 复杂度，让强/快模型 1 秒意识到“原版 A 在当前包里已变成 B”），并在读图回执加 1 句识包确认。
3. **机位与缓存治理**：默认给**固定多视图合同**稳住弱模型不迷路，辅以**带次数上限的局部特写与切片**供强模型深查；`pi-ai` 中保持历史纯文本只追加、活动图仅放当轮末尾临时消息（落盘剥离）以保 90%+ 前缀缓存命中；原生 Harness 在 `SKILL.md` 引导“先过硬校验再按需看图（`<=2` 次/任务）”。

### 5.3 AI 动手改建工具箱（5 层可编程 TS API）与“初稿 → 找茬 → 重编译”闭环
- **拒绝鼠标笔刷与厚网红模板，提供 5 层正交纯 TS 脚本 API（`RenoblockScriptContext`）**：
  - **Layer 0（只读查询与确定性种子）**：`ctx.base/current`（区分 `blockId` 与 `stateStr`，提供 `lockLevel/zone/innerClearance/exposedFaces/ao/groundY`）、`parts` 骨架句柄、`noise.simplex3D`（`simplex-noise` v4）与显式种子 `ctx.rng(salt)`（全仓禁 `Math.random()`）；
  - **Layer 1（画布 + 原子删旧 + 局部坐标帧 + 多格复合件）**：`set/fill/hollowBox/line(faceConnected)/clear/eraseUnowned/mapRegion`（**单次预览原子支持删旧+改新**）、门/床/高植物/吊灯复合件、`withFrame(origin, TransformD4)`（全属性旋转镜像含 1.21.9+ `ShelfBlock`/`ChiseledBookShelf` 与无条件楼梯手性翻转）及墙面局部帧 `withWallFrame(u, v, d)`；
  - **Layer 2（WorldEdit / Axiom 式可组合 Mask 与 Pattern）**：`mask.block/tag/state/exposed/above/below/adjacent/zone/part/onlyGreen/and/or/not/where`；`pat.solid/preserve`（按基础 `blockId` 保属性换材）、`pat.cluster`（3D 簇噪+分位数严控 60/30/10）、`pat.gradient` 及 **`pat.autoshade`（按体素 AO/檐下阴影/墙脚潮气映射暗→亮色带，治本消灭千层糕与块呕）**；
  - **Layer 3（高杠杆改建原语 · 可选快捷键，绝不限制强模型手写自由代码）**：M0 落校准后的核心原语（`preserveReplace`、`planarFrameAndBand`、`recessedOpening` [遇净空不足优雅降级向外贴框]、**`recladAndExtendRoof` [既有屋顶保轮廓换材+安全挑檐+区分楼梯/半砖]**、纯 TS 距离场 `distanceFieldRoof`、可选安全檐下 **`autoSpawnProofLight`**、2-hop 夹断 `postEditSnap2Hop`），并全原语支持三态 `writePolicy: "air_only" | "green_replace" | "replace_matching"`；Phase B 按双盲测诊断实证补齐两翼工具——*选区配色翼*（`pat.family`、`mask.colorNear` + 模型手动开关 `pat.paletteMatch({ jitter })`、`mask.connectedFrom`、`belowRoof`）与 *空间改建塑形翼*（脚本原生 `ctx.expandBounds` 自动算 `negativeShift`、`move/stack/clone` 复用 $D_4$ 手性、外凸柱框/门廊/屋顶塑形/避箱开窗、及 ~15 行纯坐标采样器 `bezier3D`/`catenary`，拒绝重型曲线黑盒）；v0.1b 拓展 `smoothSkirt` 与 4 几何原语；
  - **Layer 4（按需重复部件“草稿”单改批贴，M0 预留类型、v0.1 早期实现约 600–900 行纯 TS）**：聚合为 1 个 MCP 工具 `draft_component(define|preview|match|stamp|recompile)` + 差异风格吸管 `RenovationSwatch`——利用骨架中的 `globalSymmetry` 与 `facadePeriodicHints` 线索，由模型按需框出单个典型开间进带 2 格只读光环的微型沙盒精修，经 $D_4$ 模糊骨架匹配（忽略花盆/杂物与室内家具）批量展开为标准静态层次 `groupId` 层（逐实例过红/黄锁与三方旧值核对，冲突例自动跳过单列，外扩重叠遵循实块优先与 `seamPolicy`）。
  - **规则三层分级（`SKILL.md` 与内置 PI）**：**L1 常驻物理与契约硬核（~800–1,000 token，绝不含审美说教）**仅含硬安全锁、版本锁、`opId`/`revision`、`RenoblockScriptContext` 签名与 1 份 ~30 行黄金范例；**L2 原则与可选风格指南**作为 MCP Resources（`renoblock://guides/...`，默认 OFF，按需读取）；**L3 工具耦合脚手架**通过 `palette_suggest` 与数值化 `audit_diff` 稳住快/弱模型。
- **阶段断点续跑 + 反思修改闭环**：
  1. **持久化 4 阶段回执 `StageReceipt`**：`S1_COMPREHENSION` 绑 `baseVolumeHash` 永久缓存免重复扣费；`S2_BAY_PREVIEW` 默认作为“先花约 ¥0.10 试改一个开间看图 → 满意再铺全屋”低成本暂停点；
  2. **硬门禁先过筛（扣除原房旧伤指纹）** → **独立盲审视角对照 3D 图钉保留/改善点找茬** → **改脚本参数从 `BaseVolume` 整份重编译（上限 2–3 轮，变差自动回滚）**。

---

## 6. 演进路线（详尽分步施工见 [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md)）

- **Stage 0.5 & Step 0（已完成）**：建筑理解、改建方法论、WorldSmith/TuffViewer/PixelBuilder/Archivox 拆解、Step 0 识图体检收尾与 6 路战略校准（`D-14`）全部收口。
- **Milestone 0（Step 1 → Step 4 · 单版 `1.21.11` `.litematic` 极速证伪/证实）**：冻死 `packages/contracts`、离线 `1.21.11` 物理谓词快照（`net.minestom:data` + `mcmeta`）、`nbtify`+`fflate` `.litematic` v7 原位对齐读写与保守中性聚类（+5 分钟真 JSON 回归）→ 极简 Mojang/BMCLAPI 现下抽壳 + 瘦身 3 层零着色器渲染 + 最近邻 2D 原版/资源包对照图与 `inspect_pack_blocks` → 4 项刚需生存检（含创造空腔通行豁免）+ 校准后原语 + `golden_script.ts` → 本地 Node 子进程跑 `pi-ai` 预检、完整 `runs/` 黑匣子、单阶段回放、Java 21 无头 GameTest 与陌生房双面盲选。
- **v0.1a（Step 5a · Pillar A 最小口碑首版）**：无头 `<10` 工具 `MCP 2026-07-28` Daemon + 极薄浏览器 WebGL 3D 审阅/涂锁/拉帘/夜景/暗点/切片/导出视口（优先服务已有订阅 Agent 玩家快速验证口碑），落地完整 `auditSurvival` v2、老家人体工学动线体检、冰道/水电梯/交易所保护、`Recycle-First` 净材料单、Litematica 状态防假缺料与可选“零拆毁 15 分钟快捷包”。
- **v0.1b（Step 5b · 全民工作台与几何拓展）**：补齐内置 PI 面板、`QuickJS-NG` 16K 沙盒、剪影/4 阶明度与其余 5 类 BE 代理、Java 21 多版本物理导出器、`.schem`/`.nbt`、`smoothSkirt`、`draft_component` + `RenovationSwatch`、`mods/*.jar` 静态渲染与正负点选分割。
- **v0.2（Pillar B 大城与跨端扩展）**：多核 `worker_threads` 流式 `.mca`/`.mcc`（基于相对地表 `DTM` 的多高度层 Multi-Strata 扫描、安全克隆回写 + 1-chunk 清光环）+ 2D 语义/地下红石 X-Ray 与下钻缩微定位包 + 大城美学 4 层闭环（`CityMasterplanJSON` 2D 色框/屋顶锚点 + 动脉与样板房配方双冻结 + 保魂优先双轨 [原城各异保轮廓 / `RBush` 克隆盒 70/30 变奏+相邻互斥] + 按完整街道/街区岛切租约与软过渡带 + 跨界统计闸门与 Hillshade/45°鸟瞰/1.62m 街景盲审）+ 多 Agent 4 原语 + 基岩外包 Rust `bedrock-leveldb`/`bedrock-world` 单文件 CLI + 外部 Showcase + Python SDK + OptiFine CTM。
