# Renoblock 关键决策与已排除死胡同（每条 <= 5 行）

记录“为什么选 A 不选 B”以及“已证伪路线 / 典型 6 关归因案例”，防止后续新对话重复兜圈。

---

### D-01 · 产品形态选 Pattern B（本地守护进程 + 浏览器 3D + MCP/CLI/Skill + 内置 PI）
- **决策**：单一本地 Daemon 同时提供浏览器 WebGL 工作台、标准 MCP（`<10` 聚焦工具 + `MCP 2026-07-28` 无状态契约）与 CLI `--json` + `SKILL.md`（联动原版 Claude Code/Codex/Antigravity）以及内置 `pi-agent-core` + `pi-ai` BYOK。
- **否决**：Pattern C（App 后台套壳拉起用户消费订阅 CLI/OAuth）触碰 Anthropic/Google ToS 高危区；纯游戏内 Mod 被版本碎片化锁死；首期不打包 Tauri/Electron 避开签名与体积负担。

### D-02 · 1.14–26.x 同版本无损精修，不做跨版本世界/蓝图升级器
- **决策**：拖入什么现代版本就按 `misode/mcmeta` 锁死该版本方块白名单、同 `DataVersion` 无损导出；1.12 `.schematic` 与旧存档只给外部工具链接（`Chunker`/`je2be`/`Harusarri`/`Bloxelizer`）与游戏内 3 步无损教程。
- **原因**：全网无单个轻量开源工具能无损处理 1.12 扁平化 + 1.20.5 物品组件化；同版翻新彻底消灭跨代清空箱子风险，并砍掉数千行历史 DFU 维护负担。

### D-03 · 否决 3D 网格往返（MC → OBJ/Blender → 体素化回 MC）
- **决策**：翻新主流程一律在原生体素 IR 上进行，拒绝走 3D 网格往返。
- **原因**：实证确认网格体素化会不可逆销毁楼梯/半砖/玻璃板/栅栏/门/灯笼几何、朝向与含水状态、室内空间、红石及 100% NBT/实体。

### D-04 · 排除 Amulet-Core、prismarine-schematic、headless-gl 与仓库原版贴图；NBT 选 `nbtify` + `fflate`
- **排除项**：`Amulet-Core`/`PyMCTranslate`（2026-01 已转闭源付费）；`prismarine-schematic`/`prismarine-provider-anvil`（静默丢实体/写回 Bug）；`headless-gl`（Win+Node26 需 C++/Python 编译链易挂）；仓库绝不存 Mojang 原版 `.png` 贴图（防 DMCA）。
- **替代**：纯 TS 净室编解码（基于 **`Offroaders123/NBTify`（MIT）+ `fflate`（MIT）**，保精确数值类型并兼顾未来基岩小端 NBT，外层补 ~25 行串联多段 GZip + 解压字节上限熔断，补负尺寸处理）+ 统一浏览器 WebGL（在线 FBO / 离线 `playwright-core` 复用本机 Edge/Chrome，补 `--enable-unsafe-swiftshader`）。

### D-05 · 红石改用红/黄/绿三色静态拓扑分级，否决“6 元组安全换皮”
- **决策**：红灯（本体+传导/支撑/QC/活塞链/侦测面/比较器隔墙/音符盒底材）硬锁，黄灯（贴黏液块防粘块、挡水墙、爬坡红石斜上空位、幽匿隔音羊毛）默认锁并优先外贴薄框，绿灯（70%–90% 纯外壳）放手改。
- **原因**：双评审在 Java 源码中证伪 6 元组——`tnt`、`redstone_lamp`、`copper_bulb`、`packed_ice`、`blue_ice`、`barrel`、`amethyst_block` 与未涂蜡铜块均会穿透 6 元组导致炸房或电路失效。

### D-06 · 视觉与编辑闭环：2×2 诊断卡 + 理解闸门 + 改参数整份重编译
- **决策**：固定视角+1.62m 眼高 `2×2` 诊断卡（实材 / 去贴图语义素模+AO / 黑白剪影 / 4 阶眯眼明度图，大字号零叠字）+ 自动派生硬事实骨架 JSON；先考过《读图体检回执》才解锁写权限；AI 写短脚本调 5 层可编程 API（见 D-11），反思后改参数从底座整份重编译（限 2–3 轮，变差回滚）。
- **原因**：`BIM-Edit` 证裸改建筑全对率仅 3.4%，Step 0 实证紧凑骨架 JSON 可使快模型思考 Token 降 69% 且准确率追平旗舰；`deepslate` 必须补顶点 AO、10 类 BE/实体代理模型与高清完整图集。

### D-07 · 内置 PI 安全与 Windows Shell：结构化工具 + ripgrep + 工作区隔离 + QuickJS-NG 沙盒（v0.1）
- **决策**：内置 BYOK 基于 `@earendil-works/pi-agent-core` + `pi-ai`，读写搜用内置结构化工具 + `@vscode/ripgrep`；原蓝图只读拷贝入独立工作区，工作区内放手跑、区外写删/联网经 `beforeToolCall` 弹 UI 确认；删掉 CLI 改锁后门，只暴露脱敏元信息（`isNonEmpty`/`hasSignText`）并屏蔽蓝图自由文本防注入；v0.1 正式对外时用 **`@jitl/quickjs-ng-wasmfile-release-sync`（MIT）+ 16K `Int32Array` 批量缓冲**关住 AI 脚本（M0 本地验证先用 Node 子进程省 1–2 天）。
- **原因**：`node:vm`、`ShadowRealm`、`worker_threads --permission` 均非安全沙盒，`isolated-vm` 存在 Windows 编译链与 RCE 漏洞（`GHSA-864f-rcv7-6rh4`）。

### D-08 · 正式采用 GPL-3.0 协议 + 防白卷盲选评测 + 开发者无头 GameTest
- **决策**：仓库正式切换为 **GPL-3.0**（维护 `THIRD_PARTY_NOTICES.md` 并在产品关于页展示，MIT/ISC/Apache-2.0 依赖与 GPL/LGPL 生态全面合法兼容，但仍坚持零拷贝净室洁癖与禁用闭源/ARR）；评测取消会放过白卷的 5 轴均分，改用“每栋 2 保留点 + 2 改善点”对照原样与 `$0` 简单换材盲选；真机验收走 MC 1.21.5+（本机 `1.21.11` + Java 21）原版无头 GameTest + `SlopeCraft/mc_schem` 预言机。

### D-09 · 放弃扫描启动器空壳 Jar，原版资源走“官方源 / BMCLAPI 现下抽壳缓存”+ 离线 `mcmeta`
- **决策**：用户只选游戏目录挑蓝图/存档/自定义包（支持 `.zip` 与文件夹版）；原版贴图经用户勾选 EULA 后从 Mojang 官方源（或国内一键切 BMCLAPI，强制署名 + `Renoblock/<ver>` UA + SHA-1 核验）现下 `client.jar`，仅抽 `assets/minecraft/` 存 3–6MB 本机缓存并立删 `.jar`；主流版本 `mcmeta` 随包离线分发，解耦 `targetDataVersion` 与 `renderAssetSource`；CC0 纯色兜底硬禁止 AI 选材。
- **原因**：国内启动器广泛存在 `inheritsFrom` 空壳 Jar 与版本混搭，且真实玩家资源包常为未压缩文件夹；官方源与 BMCLAPI 均稳定且零分发合规。

### D-10 · `deepslate` 采用“3 层零着色器黑洞切法”，拒绝多页图集 Shader 与重型外挂渲染进编辑循环
- **决策**：单栋用 `potpack` 拼单张 `4096²` CPU 图集（`fast-png` 预乘染色/补边/第 0 帧裁剪）+ 2× 超采样 + 45 行 AO + 10 类 JSON 代理模型 + `cutY` 水平剖切 + 15 行纯 TS 剪影/4 阶明度后处理 + `depthMask(false)` 独立锁层；v0.1 再顺手把 3D BFS `blockLight` 混入顶点色做零着色器夜景与 MiniHUD 暗点红框。
- **原因**：Track 6 实证 `Overviewer`（21s 起步）/ `BlueMap`（400MB 缓存无 `cutY`）/ `MCA Selector`（绑 JavaFX）均不适合 `<1s` 交互编辑循环，仅留作 v0.2 Job 3 终稿美图外挂。

### D-11 · 5 层纯 TS 可编程脚本 API + 弃用 CGAL 直线骨架 Wasm 与鼠标笔刷
- **决策**：拒绝鼠标拖拽笔刷、字符串数学表达式与厚网红模板；将 WE 掩码/保属性、Axiom `Autoshade`/簇噪、局部帧 `withFrame(D4)`/`withWallFrame(u,v,d)`、原子删旧+改新与 M0 五大原语译成纯 TS API（`RenoblockScriptContext`）；屋顶改纯 TS 去毛刺离散距离场（每格楼梯下强垫实心底块）；M0 死锁 `1.21.11`（`4671`）`.litematic` 并先用 `golden_script.ts` 验原语表达力。
- **原因**：Rapidata 裸 `set/fill` 使快模型落后 508 Elo；Archivox 实测禁止脚本内删旧方块导致两步割裂；CGAL Wasm 在体素锯齿与奇偶跨度交汇极易破洞。

### D-12 · 重复部件“草稿单改批贴”+ Litematica 原位偏移对齐 + 旧伤指纹与断点续跑
- **决策**：大型对称/多开间建筑由模型按需框出母版进微型草稿沙盒精修，经 $D_4$ 模糊骨架匹配安全批贴（M0 预留类型与 64 组合手性变换，v0.1 早期实现 `draft_component`）；导出 `.litematic` 写 `negativeShift` 进 `Region.Position` 保原位 1:1 对齐；校验按 `(ruleId, posKey, causeSignature)` 扣除 `baseDefectFingerprint` 原房旧伤；持久化 4 阶段 `StageReceipt`。
- **原因**：避免外扩 1 格挑檐回游戏错位闪红框、避免老房旧伤（如原有 1×1 村民交易格或地下暗角）死锁门禁。

### D-13 · Mod 方块与强机械 Mod（AE2 / Create 等）：默认红灯硬锁 + 1 格黄灯缓冲 + 静态模型零成本渲染
- **决策**：所有非 `minecraft:*` 方块默认红灯硬锁并 100% 透传 NBT；带 NBT 或属科技/机械命名空间及 `create:super_glue` 等实体粘合包围盒自动加 1 格黄灯缓冲圈，3D 视口支持一键框锁机房，外围绿灯壳照常翻新；AI 默认仅用原版方块施工（生存方块过滤自动跳过 Mod）。
- **渲染与节奏**：M0 画紫色占位盒；v0.1 复用资源包 ZIP 解析器读 `mods/*.jar` `assets/<modid>/` 渲染静态建筑 Mod 块，Create/AE2 动态机械继续画带标签半透明保护盒。

### D-14 · 竞品校准、正式定名 `Renoblock`、双支柱差异化、生存防暴毙与大城/基岩边界（2026-12-16）
- **品牌与双支柱**：原内部代号 `Renovox` 正式定名为 **Renoblock**（`renovate + block`，避开与竞品 `Archivox` 撞韵）；确立 **Pillar A（M0+v0.1 老生存存档长久可玩）** 与 **Pillar B（v0.2 `2000×2000+` 大城市多核流式 `.mca` + 2D 语义/X-Ray 瓦片 + `RBush` + 多 Agent 4 原语）** 双支柱北极星，否决 `DreamCubed`（1.12.2/无楼梯与 NBT）与自研 WebGL SVO。
- **生存可玩性与物理纠偏**：用户手动开关 `excludeSurvivalUnobtainable`（4 分类避误杀 `wall_torch`/`farmland`）与 `softPenalizeExpensive`（随版本联动如 `1.21.5+` 磁石变便宜、`1.21.9+` `iron_chain`）+ 3D 吸管自定义排除；新放树叶强写 `persistent="true"`、默认优先涂蜡铜；解析 **`1.21.5+` `block_pos`/`sleeping_pos`** 与旧 `TileX/Y/Z` 双版实体；箱盖按 `isRedstoneConductor`、悬挂物前后双查、**悬空岛改 26 邻接**（M0 做 4 项刚需，村民挤压/农田/火灾/冰雪/信标等 6 项排入 v0.1）。
- **视觉、MCP 与规则分层**：**OKLab + 环形梯度粗糙度**取代 CIELAB；MCP 精简至 `<10` 顶层工具 + `MCP 2026-07-28` 无状态 `opId`/`expectedRevision` + `CVE-2025-66414` 校验；提示词改 **L1 常驻硬核（~800–1,000 tok，零审美说教）+ L2 按需 MCP Resources + L3 `palette_suggest`/数值审计**；v0.1 落地 `QuickJS-NG` + 16K `Int32Array` 零逐格 FFI（Host 侧 `stripTypeScriptTypes({ mode: "transform" })`）；基岩版 M0 仅预留 4 个轻量契约字段，v0.2+ 外包 Rust **`BE-Community-Dev/bedrock-leveldb` + `bedrock-world`** 单文件 CLI。

### D-15 · 开工前压力测试与三路调研校准定稿（2026-12-16）
- **贴图与物理表解耦（全线不碰用户本地游戏目录）**：M0 Step 2 直接实现极简 **Mojang/BMCLAPI 现下 `client.jar` → 核验 SHA-1 → 仅抽 `assets/minecraft/` 存缓存并立删 `.jar`**（M0 走 CLI `--accept-mojang-eula` ~150 行纯 TS，v0.1 直接复用于前端弹窗，彻底免除中文路径/魔改整合包 Jar 坑）；`1.21.11` 物理谓词表由开发者离线以 MIT `net.minestom:data:1.21.11-rv2` + `mcmeta` + ~25 行特例表拼装随包分发（边缘差异由 Step 3 GameTest 真机兜底，v0.1 扩多版再补 Java 导出器）。
- **无巨型 JSON 理解 + 资源包最近邻对照图**：复杂/超大存档改“折叠索引 + 按需轻探针（`probe_region` 压缩摘要限 5 次、`trace_network`）”；Step 1 骨架含剥 `persistent=false` 树叶后的 **6-邻接保守中性聚类 `clusters[]` + 4 格受限人工走廊地下 BFS + 脱敏物品大类指纹**，完工立跑 5 分钟 `B1/B3` 真 JSON 回归；**普通未明绿灯小构造不提前冻结、放权模型自决**并归入独立可撤回图层组（`misc/cleanup`）；资源包支持加 `visualDrift` 偏移检测 + **全最近邻放大（Nearest-Neighbor）2D“原版 vs 资源包”高频方块并排对照图** + 按 ID 按需查图工具 `inspect_pack_blocks` + 1 句识包确认。
- **Step 2 瘦身 + 老房原语 + 创造空腔通行豁免**：Step 2 保留现下抽壳，M0 先出实材图 + 原版/资源包对照图 + 素模/锁叠层 + `cutY` 室内剖面 + 5 类高频代理（盔甲架/潜影盒画半透明朝向框），剪影/4 阶明度与其余 5 代理延后；Step 1–2 备齐 4 样本基准（`B2` 降为 I/O 与高层切片压测件）；原语增 `recladAndExtendRoof`（仅斜脊透缝垫底）、三态 `writePolicy`、可选檐下安全补灯（不强行接管强模型设计）与试退重物化复核；**通行与人体工学体检按 `Build Profile` 分级**：`Creative Landmark` 降为非阻塞提醒允许模型忽略（豁免装饰空心/原不可达空腔），`Survival Base` 仅对原可达核心生活动线硬保护。
- **Pillar A 生存交付与 v0.1a/v0.1b 拆分**：翻新放手出完整最佳成品，默认导出完整投影 + 按 `groupId` 自由勾选 + `Recycle-First` 就地回收净材料单 + Litematica 状态清理防“假缺料” + 可选纯程序筛选“零拆毁 15 分钟快捷包”；选材改原房已有材保底 + 手动进度档；纳入冰道/水电梯/交易所/门厅卸货区保护与 Step 4 双面盲选（附室内剖面+暗点+去标签账单）；Step 5 拆为 **v0.1a（无头 MCP + 极薄 Web 3D 审阅/涂锁/导出视口）** 与 **v0.1b（内置 PI 面板 + 多格式 + 外围扩展）**。
- **v0.2 大城美学闭环（与 M0 严格隔离）**：M0 契约仅多预留 `prominence?`、`<clusterId>/<part>` 与 `blockedOutwardFaces`（M0 防凿山、v0.2 防联排穿墙）；v0.2 采用相对地表 `DTM` 多高度层扫描、保魂优先双轨（原城各异则 100% 保原轮廓只统街道锚点与色系，仅对批量克隆盒启 70/30 变奏 + 相邻互斥）、按完整街道/街区岛切租约 + 软过渡带 + 2D 色框/屋顶单块锚点 + 跨界统计闸门与高程/45°鸟瞰/1.62m街景盲审。

### D-16 · Step 3 亲眼看图复盘：四档换皮锁、两翼工具与 v0.1a 框选/地标保护（2026-12-17）
- **四档锁松绑（治 `B8`/`890 Jump` 单格厚外墙斑点狗）**：保留 🔴 `RED_HARD`（元件本体/箱/实体占格/农田/音符盒底材/侦测器观察面/贴黏液黑曜石/Mod），新增 🟠 **`RESKIN_SOLID_ONLY`**（严格基于 `INERT_SOLID_CONDUCTOR` 纯惰性实心块白名单，允许挂画/告示牌背墙、红石惰性支撑传导墙与挡水实心壳原地换皮，严禁删空或改非实心/功能块），交付配 Java 21 + `1.21.11` 官方无头 GameTest 200-tick 真机仿真兜底。
- **两翼工具与重型曲线边界**：补齐“选区配色翼”（`pat.family` 材质族 + `mask.colorNear` OKLab 近色 + 模型手动开关 `pat.paletteMatch({ jitter })` + `mask.connectedFrom` + `belowRoof`）与“空间改建塑形翼”（脚本原生 `ctx.expandBounds` 自动算 `negativeShift` + `move/stack/clone` 复用 $D_4$ 手性 + 外凸柱框/门廊/平顶升斜顶/避箱开窗）；**重型自动铺路/复杂曲线不写黑盒原语**，仅给 ~15 行纯坐标采样器（如 `bezier3D`/`catenary`）把自由度留给强模型。
- **两项独立盲测诊断（严防多变量混淆）**：Phase B 改工具前先分开跑：① **诊断 B**（`B4`×2 + `B8`×1 `hydrogen-xhigh` 纯盲做 → `diag_trace.jsonl` 埋点 → 拆盲盒访谈）；② **诊断 A**（用户补充的粗糙问题老房走“先零工具污染写预想给用户审 → 再用现有工具造初版 → 对比愿景与成品落差反馈”，强/弱模型各试 2 遍）。
- **v0.1a 3D 框选意图联动 + 保护地标小巧思（零侵入 M0 与探索管线）**：统一抽象为 `ZoneIntentRule[]`，玩家在 3D/2D 视口框选区域或点选聚簇即可一键预设 **3 档翻新强度（`reskin / light_remodel / deep_rebuild`）**、**保护地标（严格不动 vs 允许材质微调，如绿羊毛自由女神像改氧化铜；默认软提示，仅用户框选或指定坐标后模型登记才走硬锁；与 `允许移动`/`允许改地形` 冲突时自动降级为允许微调并显式提醒用户，且明确告知依赖模型能力）** 与可选开关 `允许移动` / `允许改地形`，不改动现有探索管线。

### D-17 · Phase B+ 留活复验与 Step 4 跨模型/真机/思维链实证定稿（2026-12-18）
- **可推动活塞链、楼梯与挡水木门安全松绑（已获 MC `1.21.11` 200-tick 官方无头 GameTest 真机实锤）**：在 `ORANGE_RESKIN` 细化 `piston_push_chain_movable`（严格排除南瓜/西瓜等 `DESTROY`、黑曜石/方块实体等 `BLOCK` 与带釉陶瓦 `PUSH_ONLY`，仅放行 `NORMAL` 可推动惰性实心立方体，并在同级橙锁中优先于 `qc_neighbor` 保留可推约束），对已有实心块的 `climbing_wire_cutoff_air` 允许原地换皮（空气格仍死锁），对 `piston_push_chain_stair`/`qc_stair_reskin` 与 `fluid_wooden_door` 放行 1:1 严格同态换皮；经 Java 21 + 官方 `1.21.11 server.jar`（`net.minecraft.gametest.Main`，tick 0 锚点 `summon` 挂画/展示框绕过 `1.21.5+` 结构模板 `block_pos` 校验 + `schedule 200t`）实测 `B8` 356 块换皮与 `B13` 35 挂画 200-tick 全 PASS、故意拆画墙坏例 tick 202 如期 FAIL。
- **反同质化与风格保魂机制（`M1 + M2 + M3`，零硬限、零风格透题、不引入静态 M4 色卡）**：实测 7 轮基线暴露 1.14+ 占比 35.7%–65.9%、深板岩/灯笼同质化及 `B10` 未来塔偏航为木屋；采用纯客观无标签 `styleDna`（材质 6 类占比、资源包优先 OKLab 明暗彩度、屋顶坡度比、照明流派、`post114Share`；**`recycleStock` 仅生存模式 `survival_base` 输出**，**砍掉**易误伤石头雕塑的“火柴盒启发式”和脆弱平直度指标）+ 速查表去偏置与无楼梯方块配对提示（M1）+ 改造前设计单默认 `preserve_lineage` 且把 `contrastTrimBlocks` 独立于 `recycledAnchors`（M3）；已在风格完全相反的 `B10`（未来塔：深板岩/灯笼双归 0%，`1.14+` 降至 20.3%）与封存留出 **`建筑5`**（中世纪木屋：自然保住红砖/云杉/石砖/暖光，`1.14+` 仅 14.1%）双端反向实证无风格偏带；经 `Hydrogen XHigh` 解剖 DeepSeek 原始 CoT 证实 **M0 无需笨重的静态 M4 色卡生成器**。
- **弱/快模型推理强度不人为截断策略**：`deepseek-flash` 默认启用 **`reasoningEffort: "max"`**、`maxTokens: 65_536` 与 `timeoutMs: 600_000`，允许模型（尤其是弱/快模型）以耗时换质量；产品层由进度流与用户“停止”按钮把控耗时，绝不人为在 32K 截断思考链。
- **开发期本地 3D 交互剖面台与 v0.1a 产品交互备忘**：零新依赖落地 `scripts/dev-viewer.mjs`（60fps GPU 实时 X/Y/Z 剖面滑块 + `baseOffset` 原位对齐前后对比 + 自动发现全部实测）；v0.1a 新增**改造前设计方案确认闸门**、**M6 可视色卡分支**与**引导式需求澄清工作流**（均严守边界不提前拖入 M0）。

### D-18 · `建筑5` 过线确认、3D 区域框选批注、`GLM-5.3-Flash max` 接入与外扩/点缀/实时回放规划（2026-12-19）
- **Milestone 0 `建筑5` 盲选过线与同口径跨模型测试基线**：用户确认 `建筑5` `Option B`（完整翻新）与 `Option C`（单退 `c1/chimney_sculpt` 烟囱）均达到 M0 生存采纳过线标准；下一轮 4 组并行对比（`DeepSeek-V4.1-Flash max` + `GLM-5.3-Flash max` × `B5, B10`）配 `Gemini Helium (XHigh)` 思维链深挖，严守**测试口径 A（暂不修改核心提示词与 `expandBounds` 实现，保证与 `Neon` 100% 同口径归因）**。
- **`GLM-5.3-Flash` `max` 接入定稿**：[profiles.ts](../packages/runner/src/profiles.ts) 接入 `https://open.bigmodel.cn/api/v1`（`openai-responses`、`reasoningEffort: "max"`、`contextWindow: 1_000_000`、`maxTokens: 131_072`、`probeMaxOutputTokens: 4_096`、`probeTimeoutMs: 120_000`、`timeoutMs: 600_000`、`clearThinking: true`），[pi-client.ts](../packages/runner/src/pi-client.ts) 支持 `clearThinking` 自动剥离前序轮次旧 `thinking` 块并保留当轮完整原始思维链落盘。
- **`expandBounds` 放宽与产品级高级滑块（待 4 组基线对比结束后落地）**：取消现有静默截断，默认水平软上限放宽至 **8 格**、`allowLargeExpand: true` 放宽至 **48 格**、向上 **+96 格**，并加总体积防爆内存熔断（`<= 200 万格`）；若在有切边的单栋生存投影里水平外扩超 3 格，仅在审计输出非阻塞碰撞提醒而不硬拦；**未来产品在“高级选项”页面提供滑块允许用户自由调节外扩上限**。
- **外部装饰物 / 附属点缀强度（v0.1a 归入 `ZoneIntentRule`）**：提供 3 档 `minimal / balanced [默认] / ornate`，**以提示词引导为主（不做完整/非完整方块硬规则）**，高档允许 1–2 格外扩点缀豁免并强制归入独立可一键关闭分组 `c1/ext_ornament_*`；示例必须成对呈现反差风格（现代 vs 古典）防止风格偏带。
- **3D 区域框选批注 & 渐进式变化动画 / 实时交互回放**：
  - 开发期 [dev-viewer.mjs](../scripts/dev-viewer.mjs) 已率先落地原型：3D 射线点击两角框选 + X/Y/Z 切面一键转选框 + 原建筑基坐标对齐 + 彩色半透明/线框渲染 + 自动发现 `runs/` 与 `temp/diag_runs/` + 本地 `user_annotations.json` 持久化 + 一键复制 Markdown/JSON，v0.1a 直接升格为正式 `ZoneIntentRule[]` 框选与批注面板；
  - **渐进式建筑变化动画与实时交互步骤回放**（记入 v0.1b / 产品交互路线图）：AI 放置/替换方块时用轻量过渡动画展示新方块浮现与旧方块退场（**提供一键禁用开关**照顾性能或偏好）；交稿后基于真实分组/操作日志做**纯前端实时渲染回放（不录视频）**，并与反馈闭环打通——用户停在任意一步即可标注“此步不好/撤销/定向修改”。

### D-19 · 跨模型思维链排雷实证、`DeepSeek max` A/B 验收与 Milestone 0 正式收官（2026-12-19）
- **4 组口径 A 跨模型基准与 `Helium XHigh` 思维链解剖**：对 `DeepSeek-V4.1-Flash max` 与 `GLM-5.3-Flash max` 在 `B10` / `B5` 的 4 份全量原始思考链（152 万字符）进行硬回退取证，揪出 8 个被旗舰 `Neon XHigh` 掩盖的工具/文档缺陷（`ctx.rng` 签名误标、`.properties` 缺漏、`render_view` 大小写枚举黑屏、`find_locks` 6KB 截断丢红锁、`run_script` 未标无状态导致增量洗白、`slice_region` 跨层图例漂移与 `baseOffset` 未减回、`SPAWN_DARK_SPOT` 空气/地板坐标混淆、`autoSpawnProofLight` 硬卡 4 格层高与 `skeleton` `ceilY` 井口偏高）。全部 8 项修复 + `expandBounds`（默认 8 / 大扩 48 / 向上 96 / 200 万格防爆熔断）+ `--debrief` 热缓存追问已落盘提交（`bd3dce3`，`38/38` 单测全绿）。
- **`DeepSeek max` 修前 → 修后 A/B 验收（MC `1.21.11` 200-tick GameTest 2/2 PASS）**：
  - `B5` 由 `D+` 3 轮崩 1 次（烟囱开窗/大铁砧帽/锯齿檐/独眼窗）跃升为 **`B-` PASS 1 轮零报错**（5m31s / `$0.131`，14/14 分组试退 0 回归，4 处几何硬伤 100% 清零）；
  - `B10` 补出西门悬挑雨棚、消除顶舱悬空角柱、开始采用 `preserveReplace`/`pat.cluster` 且 `render_view` 0 黑屏，但因语义判断失误把 S3 蓝玻璃天窗铺实，清晰划清了 **Harness 可治（几何/工具误差）** 与 **需靠 v0.1a 宿主交互兜底（分组一键回退、3D 框选批注、天窗地板标签）** 的边界；不再重跑慢至 50 分钟的 `GLM-5.3-Flash max`，经济档主力聚焦 `DeepSeek-V4.1-Flash` / `Hydrogen` / 未来本地 `Qwen4-35B-A3B Q4_K_XL`。
- **v0.1a 宿主独有能力定稿（吸收 `Helium XHigh` + 两份热缓存 `--debrief` 一手反馈）**：① 有状态 `patch_script` 增量修改 + 快照回滚；② 前置静态 Linter + 写入前后 Diff 回显（`B5 debrief` #1 诉求）+ `ctx.copyState`；③ **正交 2D 立面图（Facade Elevation Sheet，带方块图例与暴露深度，`B10 debrief` #1 诉求）** + **全会话持久化的 `slice_region` 统一图例** + `skylight_deck` 地板标签；④ `run_script` 自动前后局部特写图（Diff-Crop Zoom）；⑤ v0.1b 补 `plan_scratchpad` 防长思考失忆。
- **Milestone 0 正式具备收官条件**：5 包契约/IO/核心/渲染/Runner 与 200-tick 官方无头 GameTest 全线通关，`建筑5` 旗舰/单退达标且 `DeepSeek max` 完成排雷验证，下一步转入 **Step 5a（v0.1a：无头 MCP + 宿主独有能力 + 极薄 Web 3D 审阅/框选批注/涂锁/导出工作台）**，大规模跨档位多样化横评安排在 v0.1a 落地之后执行。

### D-20 · Step 5a（v0.1a）开工前 Preflight、Neon 挑刺审阅、Option B+ 仲裁与多工程隔离终版定稿（2026-12-19）
- **目标宿主与传输协议定稿（零 `mcp-stdio` 桥、无手动令牌）**：
  - 明确**放弃无命令行/Shell 宿主**（不迁就 Claude Desktop，不写 `mcp-stdio` 桥）；仅服务 **6 大带终端编程 Agent 宿主（Windows 优先）**：Claude Code、Codex（CLI/Desktop）、Antigravity（Desktop 2.0/Hub & `agy` CLI，**不重点适配将停服的 AGY IDE**）、OpenCode、PI、DeepSeek Harness（不写原生 Cordis 插件，直接标准 MCP + `~/.agents/skills/` 接入）。本机已确认 AGY 原生支持回环 HTTP MCP（`C:\Users\y\.gemini\config\mcp_config.json`：`{ "url": "http://127.0.0.1:19417/mcp?client=agy" }`）。
  - 统一采用 **单进程本地 Daemon（`node:http`，固定无冲突端口 `19417` 避开 Vite `4173`，持久化 `%LOCALAPPDATA%\Renoblock\daemon.json`，由用户 `npx.cmd -y renoblock` 独立启停）**，暴露 **无状态 `Streamable HTTP MCP`**（`MCP 2026-07-28`，`@modelcontextprotocol/sdk >= 1.24.0`，`sessionIdGenerator: undefined`、`enableJsonResponse: true`）。
  - **本地极简安全**：仅绑 `127.0.0.1` + ~8 行 `Host`/`Origin` 校验（零手动 Bearer Token 配置负担，防浏览网页 CSRF/DNS 重绑定）+ WebUI 隐形内存 CSRF 校验；**多宿主并发兜底**：每工程 FIFO `KeyedMutex` + 强制 `expectedRevision` OCC（`CONFLICT_REVISION_STALE`）+ 128 项 `opId` 幂等环 + URL 传 **`?client=<h>`** 识别来源并经 SSE 推 WebUI 实时在线徽章与冲突提示。
- **Agent 交互架构定稿（升级版 Option B+）**：
  - **9 工具无状态 MCP 为主力（`<10` 个，全部压进 `<6s` / 18s 硬中止以安全通吃 OpenCode 30s 与 Codex/DSH/PI 60s 超时）**：① `projects(list|overview|create|configure)`（允许 Agent 一条龙建工程/配元数据，**不提供 `delete`**）；② `inspect_space(slice|elevation|locks|probe|trace)`；③ `render_view`（强类型对象面板数组，消灭小写黑屏）；④ `propose_plan`（默认非阻塞 `chat_or_ui` 50ms 返回 + SSE 推 WebUI 审批卡，WebUI 提供可选“严格点击确认”开关）；⑤ `script_apply`（**`scriptPath` 优先**！Agent 用宿主原生 `write_file`/`edit_file` 编辑当前工作区 `./renoblock_<projectId>.mjs`，仅传 ~35 token 调用 MCP，彻底砍掉自研 `patch_script` 与 JSON 传 300 行代码的 96% token 浪费；`scriptSource` 仅作极短脚本备选）；⑥ `script_history`；⑦ `manage_groups`（`trialRevertGroup` 移至此按需执行）；⑧ `export_delivery`；⑨ `get_guide(topic)`。
  - **大图与提速硬规矩**：子进程**仅跑脚本吐稀疏 `IntentPatchGroup[]`（<200ms）**，由 Daemon 复用常驻缓存做 `materialize`/审计；渲染走常驻暖机 + 直接出 `640×480` 2×2 **JPEG（`<=280 KiB`）+ 文本附无损原图磁盘路径**（避开 AGY 1 MiB 上限、DeepSeek Harness V8 base64 栈溢出与 OpenCode 丢图；2D 资源包对比图仍保 ~65KB 无损 PNG）；无本机 Chromium/Edge 时优雅降级纯 CPU 2D 切片图。
  - **极薄运维/重活 CLI + 逃生舱**：`start | stop | status | setup --host <h> --apply`（默认用户全局配置 + `.bak` UTF-8 无 BOM 合并 + 装 ~600–800 tok 纪律型 `SKILL.md`）+ `gametest`（200-tick 真机长任务）+ **~35 行通用 `renoblock call <tool> --json`**（并在 `SKILL.md`/`get_guide` 简短说明，允许 Agent 按需自选顺手通道）。WebUI 内置接入教程 + 5 行「复制给 AI 一键配置」提示词。单纯 ESM npm 包 `renoblock`（`GPL-3.0-only`、零 `postinstall`、严格排除 `packages/runner`/`@earendil-works/pi-ai`、兼容打包后 `data/mc-1.21.11` 路径）。
- **多工程隔离与零冗余存储模型**：
  - 物理目录统一为 `%LOCALAPPDATA%\Renoblock\projects\proj_<8hex>\`（纯 ASCII 防中文路径坑），`project.json` 存可随时自定义的 **`displayName`**；除 `projects(list|create)` 外全部业务 MCP 工具强制显式传 **`projectId`**（绝不依赖 WebUI 当前标签，杜绝切换标签劫持 Agent）；WebUI 顶栏提供多工程选项卡 + 重命名/克隆/删除（仅删内部工程）+ URL Hash 独立定位。
  - **分层存储（绝不整盘傻拷大存档）**：`v0.1a` 投影（`<= 16 MiB`）走 `mode: "embedded_schematic"`，保存极小不可变 `source/base.litematic`，**每轮迭代只存 `script.mjs` + `audit.json` + 渲染图（不每轮落盘冗余 `result.litematic`）**；`v0.2` 大型世界存档走 `mode: "readonly_world_ref"`，按白名单只读直连 `level.dat` 与框选命中的 `region/entities/*.mca`（**1 字节不碰 `DistantHorizons.sqlite` 等无关数据**），仅存稀疏补丁并在最终回写时按修改区块做 Copy-on-Write 备份。
- **v0.1a 瘦身裁剪 & 4 层解耦 WebUI（留足后续专项 UI/UX 美化空间）**：
  - **前端技术栈与懒触发 EULA**：`packages/web` 采用 **Vite + TypeScript + React 19 + 原生 WebGL2**，严格 4 层解耦（`ui/`[纯 CSS `--rb-*` Token，可整层替换美化] → `state/` → `client/` & `engine/`[纯 TS WebGL2 + 1-bit 占用位图 Amanatides-Woo DDA `<0.05ms` 拾取 + 2 字节 `aLight` 0ms 昼夜暖光 + 独立动态暗点/锁叠层 + `gl.SCISSOR_TEST` 拉帘]）；**Mojang EULA 弹窗懒触发**——刚进 WebUI 不弹窗不下载，仅当实际加载蓝图且本地缺原版贴图时再弹下载确认（勾选“继续即代表你同意 Minecraft EULA” + 官方链接 + BMCLAPI 加速切换）。
  - **v0.1a 45% 瘦身红线（核心差异化零损失）**：① 跳过所有中心插件商店审核与 MCP Apps（2/6 宿主且 1 MiB/CSP 不适 3D）；② 暂不做 `~350 行 block-model-solver.ts`（留 v0.1b，v0.1a 只修 `resource-pack.ts` 5 处现存 bug/Zip-Slip/64 MiB 熔断 + `iron_chain`/`chain` 别名）；③ `auditSurvival v2` 先落 2 项最高频检（**岩浆近木火灾 + 村民交易格 `y+1` 锁**），其余 4 项与楼梯分面挡光留 v0.1a.1/v0.1b；④ 手动 3D 涂锁并入 `ZoneIntentRule[]` 第 4 档 `locked`，3D 吸管简化为 3 档生存预设 + 点击方块一键拉黑；⑤ 引导表单向导、M6 色卡器、15 分钟零拆毁包、自动 Diff-Crop Zoom、独立 `renoblock-plugins` 仓与 `.glb`/`.obj` 模型导出留 **v0.1a.1/v0.1b**；基于 LOD/灰模体块（Massing Model）的宏观 3D 把握留 **v0.2**。
- **Step 5a（v0.1a）四切片执行顺序**：**切片 1**（核心渲染提速 `<6s` & `<=280 KiB` + `aLight`/天空光/无上限暗点/1-bit DDA 底座 + 正交 2D 立面图 + 静态 Linter + `ctx.copyState` + 5 处 `resource-pack.ts` 修复 + 2 项高频生存检）→ **切片 2**（单进程 Daemon `19417` + 多工程隔离 + 9 工具无状态 HTTP MCP + 短 `SKILL.md` + `setup`/`call`/`gametest` CLI）→ **切片 3**（4 层解耦 Vite+React19+WebGL2 多工程工作台 `packages/web`）→ **切片 4**（单包 `npm pack` 洁净机验收 + 200-tick GameTest + 独立盲审 + 4 栋跨档位复测）。

### D-21 · 切片 1 收口画质升级（方案 A+）与批次间战略整理校准（2026-12-20）
- **洁净室边界再确认**：核验第三方非 OSI 社区许可与 `CC BY-NC-SA 4.0` 造景 Skill 包与 `GPL-3.0-only` 法律上完全不兼容（且其属 `1.21.1` 创造从零造景/非法状态/Blender 路线，与 Renoblock Pillar A 老生存存档无损翻新彻底错位）；严禁读取/拷贝/洗稿其任何代码、文本、案例库或素材，仅独立沉淀通用建筑学/几何学常识。
- **方案 A+ 渲染升级（告别 1× 噪点糊图，适配大复杂建筑 + 弱机保护 + `separate` 独立多图模式）**：实测证实 `640×480` 1× 无抗锯齿与四合一拼图都会稀释大建筑全景清晰度，而浏览器 GPU 端 **2× 超采样抗锯齿（SSAA）** 仅多耗 `~15–60 ms`（强制零 GPU 纯 CPU SwiftShader 也仅 `155 ms`）；正式提供双布局 **`layout: "separate" | "grid"`**：多图友好宿主（Claude Code / AGY / Codex / PI / OpenCode `path`）支持 **4 张独立 `1280×960` 2× SSAA 单视角图（共享总预算 `<= 600 KiB` 裸图 / `<= 800 KiB` Base64 稳过 AGY 1 MiB 红线，让大模型每张独立享全分辨率）**，同时保留 `layout: "grid"`（`800×600` × 4 格 `1624×1338` ≈ 1080p、`<= 350 KiB` JPEG）供 `dsh` 等单图宿主与省 Token 档使用；并配软渲染/`MAX_RENDERBUFFER_SIZE` 自动保护、单格 `1280×960` 特写与 GPU 0ms **`focusBounds`**（`naturalRatio > 0.40` 或局部改建时自动聚焦地上建筑/改动区）。
- **切片 2 收敛版 Option B+（无 Hook、零膨胀、双通道稳态）**：① `/mcp` 支持 `?client=<h>&images=inline|path&layout=separate|grid`（`setup` 自动为 OpenCode Desktop 配 `images=path`、`dsh` 配 `layout=grid`）；② AI 继续在当前打开工作区用原生工具编辑 `./renoblock_<projectId>.mjs` 再传 `scriptPath`；③ MCP 返回高清图与强告警摘要，同时守护进程把完整分析文件（`skeleton.json`/`locks_full.json`/`audit_full.json`/`elevations_NSEW.txt`）与原图同步落盘附路径（沙盒宿主若拦外部读盘直接走 MCP `inspect_space` 钻取）；④ **无 Hook 三层人机状态同步**（WebUI 一键复制变更提示 + 工程 `revisionLog` 与 `CONFLICT_REVISION_STALE` 自动回吐 `changesSinceRevision` + **100% 真无状态多窗口安全 `syncHeader`**）；⑤ 短 `SKILL.md` + 4 份 100% 自有原创 `references/*.md` 技法卡（以 `RENOVATION_METHODOLOGY.md` + M0 实测为蓝本，融入三平面进深/OKLab 双轴分色/背面檐底主动返工，严格守住 `D-17` 反偏置措辞，映射给 `get_guide(topic)`）。
- **Parking Lot 严格锁边（不塞进 v0.1a）**：`v0.1b` 记账跨轮防 AI 删检查点刷绿、基于自研模型求解器的 1/16 格真实接缝检、3D 曲线平行传输标架（Bishop Frame）与可选默认关闭 Hook 插件；`v0.2` 记账去色+入口对齐克隆盒去重度指标。

### D-22 · 砍掉内置 PI 聊天面板/自建 Harness、锁定 Tauri v2 桌面演进路线（2026-12-20）
- **永久取消内置 AI 聊天面板与自建 Agent Harness（覆盖 `D-01`/`D-07`/`Step 5b` 相关条目）**：既然 Renoblock 已原生适配 6 大带终端编程 Agent 宿主（且 OpenCode / Claude Code / Codex / DeepSeek Harness / PI 均原生支持自定义供应商与 BYOK），再在应用内自研聊天窗口、流式对话、密钥库、`@vscode/ripgrep`、`beforeToolCall` 弹窗与 `plan_scratchpad` 属于单人开发过度工程；正式从 `v0.1b` 路线永久删除，用户分发包永久排除 `@earendil-works/pi-ai`/`pi-agent-core` 与 `packages/runner`（`packages/runner` 仅留作仓库内 `"private": true` 的纯源码开发者评测与 200-tick GameTest 回归包，零第三方存档与密钥）；`QuickJS-NG` Wasm 沙盒降级为“仅未来导入不可信第三方脚本时再启用”的远期可选加固项；保留轻量的 `propose_plan` 方案审阅卡供外部宿主向 3D 工作台推送改建摘要。
- **桌面形态与 UI 库拍板时机**：明确不走 Electron 套壳浏览器、也不走 C#/DirectX 原生 WinUI 3 重写（避免 3D 渲染双轨漂移与锁死单平台）；锁定 **「本地 HTTP Daemon (`19417`) + React/WebGL2 前端，后期外包 Tauri v2（复用系统 Edge WebView2）+ NSIS/MSI 安装包 + 托盘常驻」** 的零返工演进路线；具体 UI 组件库（Fluent UI React v9 暗色 vs shadcn/Radix 等，排除不适配中文高密度工程面板的纯像素 MC UI 库）不阻塞切片 2，留到切片 3 开工前集中拍板。

### D-23 · 三案真实盲测驱动的渲染、水下锁、中层原语与工学升级（切片 2.5，2026-12-21）
- **实测依据**：在外部隔离工作区对 3 栋差异化真实建筑完成 `Gemini Neon (XHigh)` 全程盲测（水下红石基地 `case1_underwater_rs` `90×53×97` 首轮 `339.4k` tok；现代商业街区 `case2_commercial_block` `261.3k` tok；地形山体基地 `case3_terrain_base` `255.2k` tok），并经独立只读 `Neon (XHigh)` 挑刺复审（6 P0 + 9 P1 全部闭环修复）与 7/7 视觉复验后定稿。
- **渲染器与相机质变**：① 水/岩浆/气泡柱 6 邻面剔除 + 水下满高 `1.0`（彻底消除水体“栅栏网”与 4.6× 透明面片冗余），纯透明 `minecraft:glass` 自剔除，杜鹃花/交叉植被共面 `0.0012` 法线外推消除 Z-Fighting 闪烁；② 新增 `hideFluids` 流体一键透明（穿透水体直视水下玻璃穹顶与地形，保留全部水下结构）；③ 新增自由 1st-person 相机（`eye`/`lookAt`/`fovDeg`，缺省 `angle` 自动兜底 + 垂直安全 `mat4LookAt`），`grid` 与 `separate` 全链路按 `(mode, hideFluids)` 严格隔离网格缓存；④ 引入 `Int8Array` 法线属性 `aNorm`（`location=4`）与 **`vWorldPos = wp - aNorm * 0.002` + `[min, max+1]` 精准 GPU 裁切**，既彻底消除 `cutY` 上层 `y=max+1` 天花板遮挡，又 100% 保住单层 `y=max` 地板顶面。
- **水下开阔海与双层人工防水壳分治**：通过边界连通 BFS 识别大片开阔环境海（`>= 64` 格）标 `GREEN`（`B14` 黄锁从 `121,521` 降至 `1,846`，锁叠层从 `789,102` 降至 `33,388` 面片），解放海底搭柱与外扩造型；同时过滤海草/海带假干腔并用 `!isNaturalSeabedBlock` 守住所有人工水下外墙与屋顶（含 2 格厚人工防水壳）维持 `ORANGE_RESKIN`，自然海床无干腔维持 `GREEN`。
- **生存审计补盲与 6 个中层脚本原语**：`FLOATING_26ADJ` 引入双态锚点（自然树叶 `persistent!="true"` 仅连通树叶、不可做人工楼梯/建筑的接地桥），`UNSKINNED_EXTERIOR_PATCH` 过滤功能块与室内顶棚楼梯；`RenoblockScriptContext` 新增 `protectBlocks`（直接下沉 `set`/`clear` 硬防线）、`isProtectedBlock`、`isChestLid`、`isNearLava`（与 `auditSurvival CHECK 8` 100% 同源）、`safeSet`、`naturalSurfaceY`、`placeAttached`（支持横挂铁链/壁挂牌/地顶按钮），`findBlocks` 默认上限升至 `4096`，静态 Linter 放行自定义助手与 `ctx.pick` 子属性并捕嵌套括号 `baseAt(...)?.props`。
- **减 Token 探针、二次修改与精准边界规则**：`inspect_space` 新增 `query`/`point`/`heightmap`/`dark_spots` 4 种结构化查询（修齐负向扩界 `baseSize`/`coordOffset` 映射）+ `probe` 全量不截断分类汇总 + `locks` 紧凑坐标 + `render_view` `storyId` 快捷剖切（未知 ID 明确报错）+ `manage_groups(trial_revert_all)` + `script_apply` 默认 `grid` 拼图并拆出 `builtAreaDarkSpots`/`inheritedUndergroundDarkSpots`；**正式放弃有状态 `append_layer` 叠层**，改为在 `projects(overview)` 经词法屏蔽注释/字符串后透出 `activeGroups` 起止行号，二次修改直接精准 `edit_file` 单一真源脚本；**选区裁剪边界采用精准接口守护而非整边禁改**（`ProjectRecord.edgePolicy` 同步透出至 `syncHeader`，`boundaryCutInterfaces` 新增 `path_or_road`，仅保护被切断的铁轨/道路/水渠/洞口/邻房截面，避免边缘保守僵化）；告示牌暂维持脱敏观察；全套 `SKILL.md`、4 份 `references/*.md` 与 `API_CHEATSHEET_MD` 统一按中文重写去重。

### D-24 · Step 5a 切片 3：Fluent UI v9 + WebGL2 四层解耦 3D 工作台与二进制场景协议定稿（2026-12-21）
- **前端技术栈与视觉定位（经 `/grill-me` 与只读 Preflight 定稿）**：`packages/web` 采用 **Vite 6 + TypeScript + React 19.3 + Fluent UI React v9 (`@fluentui/react-components` 9.75 / `@fluentui/react-icons` / `@fluentui/react-motion`) + 原生 WebGL2**，严格 4 层解耦（`ui/` → `state/` → `client/` & `engine/`），由 `127.0.0.1:19417` 自动托管静态产物（`cli.ts` 自动探测 `packages/web/dist`），**不混入根 `tsconfig.json` `references`**（`npm run build:web` 与 `npm run typecheck` 分层串联）。默认**浅色 Fluent 工作室风**（自定义低饱和青瓷蓝绿主色阶 + 浅灰蓝工作室天空背景随 `uNightMix` 平滑渐变为夜空），提供可扩展 `ThemeConfig`（深/浅/跟随系统、4 套主色阶、`translucent`/`solid`/`mica`/`acrylic` 表面材质、动效强度）与轻量 `i18n` 中文词典，并为后期 Tauri v2 桌面壳预留 `PlatformAdapter`、`--rb-titlebar-inset` 与 Win11 Mica → Win10 Acrylic 回退接缝。
- **渲染浏览器子入口与 `RBS3` 二进制传输**：拆出 100% 无 Node 依赖的 `@renoblock/render/browser`（共享 `shaders.ts`、`dda-raycast.ts` 与 `scene-binary.ts`）；`buildOccupancyBitmap` 同步透传 `hideFluids` 避免水下透明模式误点隐形水；`RBS3` 帧按 4 字节对齐、顶点色量化 `Uint8Array` + 法线 `Int8Array`（省 ~35% 带宽与显存），图集改为内容哈希强缓存 `GET /api/projects/:id/atlas?key=<sha256_16>`（`ETag` + `304` + 资源包缓存键纳入 `mtimeMs:size`），彻底消灭拉帘对比与换包时的 UV 错乱。
- **零额外显存 Diff 差异高亮与只读历史回看**：在共享片元着色器增加默认 `(0,0)` 无副作用的 `uniform vec2 uDiffDim`，网格按“未动 / 已改”分段同存一 VAO（开 Diff 时 0ms 两段绘制灰化未动块、原色高亮新增/替换块，并叠加 `diffRemoved` 拆除红框）；`locksOverlay` 始终锚在 `baseIr` 坐标系避免负向扩界错位；历史迭代回看走独立只读 `previewIterCache` LRU（绝不污染并发 MCP Agent 的 `active*` 缓存），点击「回滚」才正式写入状态。
- **工作台交互布局**：3D 视口 ~75% 绝对主角 + 贴边毛玻璃轻 HUD（`1/2/3` 显式工具胶囊：浏览查块 / 3D 框选 / 吸管拉黑，GPU 同屏拉帘 + `Space` 切换、Diff 高亮、流体透明、昼夜暖光、锁/暗点/实体叠层、`aNorm` 三轴剖切与楼层快切）+ **底部可折叠底栏（水平迭代时间轴 + 实时 `groupId` 开关）** + **右侧可折叠 3 标签检查器（`审阅与方案` / `规则与选材` / `导出`）** + 浏览器直传 `.litematic`（`<=16 MiB` `413` 防爆）与 `.zip` 资源包（`<=64 MiB` Zip-Slip 校验）+ 懒触发 Mojang EULA/BMCLAPI 弹窗 + 6 宿主 AI 接入弹窗 + 一键交卷写入 `.md` 与复制提示词。
- **切片 3.5 / 3.6 实测与 Impeccable 视觉精修补充（2026-12-22）**：经核验放弃锁死 `~9.74.4` 且魔改内部类名的早期包 `@pstrikez/fluent-winui-theme`，并在 `/impeccable critique` 双盲评（`18/40 → 35/40`，CDP 告警 `32 → 0`）后收敛为单一精雕的 **Renoblock WinUI 3 桌面工作室体系**（砍掉空壳 Fluent 2 与裂色 Teams，4 套主色阶压深至 `>=5.6:1` WCAG AA、浅色冷灰 Mica 框架 `#EEF2F6` + 纯白 Layer 卡 + 1px 底边控边 + 4px/8px Token 圆角 + 独立真橙锁语义令牌 + 深色中性炭灰画布 `#1B1E23`）；3D 选区框改用 `GL_TRIANGLES` 距离自适应粗棱柱 + 半透明着面 + 隔墙淡透视边，落地 **`Alt+滚轮`（+Shift 5 格）推拉高亮面**、**无框可拖拽 3D 方向罗盘**（`5px` 死区拖拽旋镜 + 6 面锁面与悬停联亮 + `±1/±5` 步进）与已有规则原地编辑；全链路补齐 150–220ms 过渡动效与双生效 `data-rb-motion="reduced"`，修清 P0 键盘无障碍、980px 窄屏 HUD 与底栏 Flex 防裁切、28px 纯中文分组芯片、删规则/资源包 7 秒撤销 Toast 与 `?` 快捷键四色锁速查。

## D-25：切片 3.7 全栈 3D 引擎升级、铁轨松绑、全局资源包、UI 设计规范与 Agent 接手闭环（2026-12-22）

- **铁轨分级松绑（Decision 1A）**：将 `powered_rail` / `detector_rail` / `activator_rail` 以及经 **12 邻接连通 BFS**（平轨 + 8 向斜坡）连着动力/探测/激活铁轨、红石元件、6 邻接导电驱动块、漏斗或矿车实体的整条活跃铁轨网（及斜坡侧靠方块）维持红锁；真正独立的普通装饰 `minecraft:rail` 降为绿灯允许 AI 调整，同时在 `auditSurvival` 补齐按原版 `canSupportRigidBlock`（`isFaceSturdyUp` + 漏斗）校验底托与斜坡背靠。
- **全局资源包与双导入按钮**：资源包改为全局持久化（`<RENOBLOCK_HOME>/global-packs.json`，跨所有工程默认生效、兼容旧单工程列表、支持单包启用/停用开关、互斥锁与空包/符号链接防护）；因 Windows 原生 `IFileOpenDialog` 选文件与选文件夹互斥（浏览器与未来 Tauri v2 均同），彻底删除手动路径输入框，统一为**「导入文件夹」「导入 .zip」并列双按钮 + 拖拽区**，本机文件夹选择器经 CSRF 保护的守护进程接口通过环境变量传标题（杜绝 PowerShell Unicode 引号注入），未来套 Tauri 零返工切换 `@tauri-apps/plugin-dialog`。
- **3D 渲染与交互引擎升级**：
  - 4 角逐顶点 MC 风格平滑光照（复用现有 2 字节 `aLight`、0 协议破坏与 0 帧率损耗）+ 选区边界仅对真正屋顶下空洞压天光（彻底修净外墙夜景发黑与阴阳切边）+ 洞穴保底微光 + 冷/正常/暖夜景色温；
  - 贴图解码阶段自动扫描半透明像素（`8 < a < 248`），命中即自动升格进半透明混合通道（修 `tech_pack` 淡蓝玻璃/玻璃板）+ 水先于玻璃绘制；直读 `textures/entity/chest/*` 渲染真实单/双箱子（含 1.21.11 铜箱子与 1.15+ 翻转 UV）；
  - 未剖切时开启旁观者背面剔除（`CULL_FACE`）干净透视地下洞穴，开启三轴剖切时自动关闭保实心切面；新增程序化原版天空渐变、DPR/天空/柔和光影/MSAA 画质档、60fps 双通道**透视聚焦（Decision 3A，日夜均保持外围清晰蓝图鬼影）**，以及与轨道无缝互切的 **`WASD`+鼠标锁定自由漫游模式**。
- **权威 UI 规范与 WebUI → Agent 闭环**：落地 [docs/UI_DESIGN_SYSTEM.md](UI_DESIGN_SYSTEM.md)（4 区可拖拽缩放与平滑 3D 画布伸缩、z-index 分层协议、唯一 Outliner、玩家向中文方块名与暗点楼层×方位聚类、三色生效时机微标、生存/创造联动矩阵、4 档动效语法）；新增 WebUI 当前活动工程追踪、MCP `overview` 完整预设与**绝对 `recommendedScriptPath`**，并在中文 `skills/renoblock/SKILL.md` 新增「接手工作台已建工程」章节。
- **切片 3.7.1–3.7.2 实机抛光补充（2026-12-22）**：补齐选区外边界 1 格虚拟空气壳 2D 曼哈顿暖光溢散、原版 4 角加权斜向流水/岩浆网格、图集 `PAD=4` + 纯 `NEAREST_MIPMAP_NEAREST` 锐利像素采样（移除导致 D3D11 近景发糊的 `EXT_texture_filter_anisotropic`）+ 动态近远裁剪面、`resize()` 同步重绘零黑闪、拉帘 `14px` 透明热区 + `::before` 渐隐线（禁对含拖柄父元素用 `mask-image`）、左下安全区 Toast + MC 原版双击 `W` 1.85× 对称疾跑与 `2~64 格/秒` 滚轮调速、透视聚焦 `215ms` 双向渐隐渐显、未施工方案纯平滑说明卡（禁显 3D 框）、全量 Fluent 下拉/菜单 `rbFlyoutIn` 动效、统一页签数字红标、单调序号+工程匹配守卫根治场景加载条卡死、生存选材开关消歧义、以及 `ai.busy` SSE 施工期自动轻锁（仅冻配置编辑、90s 超时 + 手动强解）与 4 处 WebUI→Agent 同步盲区闭环。

### D-26 · v0.1b 提前跑通单建筑存档读写、v0.2 聚焦核心护城河（2026-12-22，已由 `D-27` 吸收修订）
- **决策**：在不打断 `v0.1a` 切片 4 封板的前提下，将**轻量级单建筑 `.mca` 本地存档读写与自动备份回写**提前至 `v0.1b` 先跑通；`v0.2` 原规划的多 Agent 协同、超大建筑与红石工程方向已按竞品实查与调研校准收拢进 `D-27`。

### D-27 · 竞品核验、双路调研校准、强模型摸底与终极单一主路线定稿（2026-12-25，B 评测与产品协作边界由 D-28 修订）
- **战略定位与竞品分界**：基于 `Archivox v2.1.0` 源码核查、`Carbon High` 挑刺复审与 `Helium XHigh` 双路调研，彻底劈开赛道——`Archivox` 基因是“空地参数化造物 CAD”（硬锁 `1.20.1`、100% 丢弃普通实体、偏重宏观壳体与雕花、无法编辑已有活体存档），Renoblock 彻底锚定 **「活体世界演化与无损爆改工作台」**（覆盖真实生存老存档 + 创造老奇观 + 服务器主城），对外宣传延后至最终版全部体验就绪后统一发布（不造样板间），但工程上实行**内部步步封板**防烂尾，且 WebUI 继续冻结至终盘验收再统一收口小巧思。
- **核心能力定型与硬边界**：
  1. **强模型全方面能力摸底前置（里程碑 B）**：大动底层代码前，先用旗舰（**`Neon XHigh` + `GPT-6.3 Astra`**）与可选快模型（**`DeepSeek max`**）在外部隔离环境跑 4 组 A/B 对照探针（① 老红石断代修复与 3 档自主设计上限；② 密集 `1×2` 内部迷宫 + 大型空壳合理内饰；③ 含 45° 斜弯铁路 + 真实 `.mca` 荒野/遗迹过滤；④ 存档考古与动态多分支提案），用实测数据定死“模型稳过 / 加表征降耗 / 下沉确定性锁与宏模块”三张清单。
  2. **红石双层验货与升级**：严格区分「物理不损坏」与「逻辑真的能用」；废除无真值盲测与无上限复杂红石盲造，落地 **Top 5/10 版本静默断代静态扫描器**（头号：`1.20.5→1.21.9` 出生点常加载移除；次之：`1.16` 孤立点/十字红石粉、`1.21.2` 刷线机、`1.16` 0-tick、`level.dat` 实验开关）+ 版本变更视觉图卡 + 显式 **`RedstoneTestContract` 靶向真机验证**（主引擎 `1.21.5+`/`1.21.11`/`26.1` 原版 `gametest.Main`，后续 `fabric-carpet` MIT 补 `1.14–1.21.4` 与假人/加速场景，弃用 `MCHPRS`）+ 简单红石自由设计/中复杂预验证参数化宏模块。
  3. **三大尺度空间表征与创造内饰**：① 稀疏生存大世界走 **L0 元数据（`hasVanillaStructure` 标而不删）→ L1 免解包 `Palette` 快筛 → L2 局部解包**；② `1000×9` 含 45° 斜弯铁路走**铁轨红锁 + 局部弧长 `(s,d,h)` 2D SDF 带状路基 + 自动分段避障桥墩**（按 32–64 格拆组）；③ `2000×2000+` 密集创造巨构改 **`16³` 稀疏流式 EDF Room Graph**（保 `1×2` 过道与 `1×1` 竖井、增 `SHARED_1BLOCK_PARTITION` 1 格薄墙锁），大型空壳创造建筑补齐**合理内饰建造**（GVD 通行禁放区 + 窗前退界 + LLM 关系清单交约束求解器）与**一键生存可居化**；保留多 Agent 并行（先单 Agent 跑通表征，首版限跨聚落/街区/车站粗粒度租约）。
  4. **长期游玩动力、千人千面与未来维度**：提取客观《世界编年事实表》向玩家提 3–5 个克制观察确认题（严禁编煽情故事）；**演化分支不写死固定 3 模板**，由 Agent 按建筑基因与环境动态提出 2–3 条差异化方向；结合新版特性规划实用设施锚点（如 `1.21.6` 乐魂空中停泊站、合成器工坊、1 小时微切片分期施工单与玩家留白位）；全仓废除三维度硬编码，改用通用 **`DimensionId` (`namespace:path`) + 动态 `DimensionEnvProfile`** 与 `26.1` `dimensions/<ns>/<dim>/` 路径解析，原生通吃主世界/下界/末地/Mod 维度及 2027 第四维度 **The Sift（筛界）**。
  5. **多版本、Mod Tier 1、轮子选型与防眼晕 UX**：先由主线程解耦全仓 36 处 `1.21.11` 硬编码，再由 `/swarm` 并行生产 5 代 `.mca` 安全 CoW 读写（`v0.1b` 纯 TS `nbtify`+`fflate`，`v0.2` 大存档按需切 Rust `fastanvil`+`fastnbt` 补 `.mcc` `0x80` 与 `entities/`/`poi/`，避坑 `prismarine-provider-anvil`）、`1.14–26.x` 精确物理表（`1.20+` `Minestom` + `1.17–1.19` `Articdive/ArticData` + `1.14–1.16` 反向投影，禁粗略降级）、`.schem`/`.nbt`、**Mod Tier 1**（按 MIT 择优移植 `deepslate` `BlockDefinition`/`BlockModel` ~400 行补 `uvlock` 渲染 `mods/*.jar` + 红锁无损透传 NBT，砍掉 Tier 2 机械动力学）、Tauri v2 官方插件薄壳（`window-vibrancy` / `plugin-dialog` / `plugin-updater` / `plugin-shell`）。终盘 WebUI 落 **5 层防眼晕 + 高发现度 UX**（自适应主屏、开场 3 张推荐起点卡、数据驱动主动发现胶囊、3 档认知深度抽屉 + `Ctrl+K`、`driver.js` 导览、`mediabunny`+`modern-gif` 对比导出）。功能性地图中服务器主城天然覆盖，RPG/解密/跑酷专项留 `Post-v1.0`。
- **Git 云端同步纪律（长期生效）**：严禁本地长期积压未推提交；每完成一个编测全绿的里程碑/切片或每次收工前，必须同步推送到云端（大底座重构走特性分支日推备份，绿灯后合入 `main`）。

### D-28 · 施工记录、宿主分工与原生环境能力摸底（2026-12-27）
- **当次交付，按需接续**。在同一工程保留可追溯的施工记录，生存、创造、蓝图和投影都可用。下次以当前实物为准，辨别已落实、已撤回和未确认的改动。首轮无需等待游玩进度，不把两个世界自动合档列为交付目标。
- **宿主分工，工程守约**。延续 D-22，由外部宿主决定是否拆给子代理、如何调度和交流。工程提供按需读取的规范、保护项与中间成果，并校验提交版本和冲突。先用轻量引导和统一提交验证需求，D-27 的生产并发写入与空间租约留待实测裁决。
- **按缺口测两个原生工作流**。Codex 与 `gemini-4-neon`（`xhigh`）各用自己的宿主。复用已有识图、单栋翻新、保护与盲测证据，优先查可重复性、失败环节与减少返工的手段。基础换材用脚本。不同宿主的结果不作裸模型排名，详见[评测口径](GATE3_COST_AND_EVAL_PLAN.md)。
- **发布按真实任务验收**。保留 D-16 现实地标保护等体验细节。已有成品能独立满足需求时允许直接使用，格式互通不等于必经加工。主城先复用通用翻新与显式保护，专项玩法仍按 D-27 后置。宣传选材留至 E。
- **用户确认（2026-12-27）**　主支持目标收至 Java 1.18+，1.14–1.17 延后，保留混合年代区块识别。B 首批为红石定向修复与换会话续改，最多 8 次。单次不设时间或 token 硬截断，用户监看并最终汇报总 token。复用 `Renoblock_test`，用户可提供长期生存存档。详见[主路线](IMPLEMENTATION_PLAN.md)。

### D-29 · 里程碑 B 收官、三支柱终局定调与 2027-01 开拍 30 天精锐路线（2026-12-30）
- **三支柱产品战略（严格剥离工程琐碎，从玩家价值出发）**：
  - **支柱 A · 生存老档复兴（Survival World Revival）**：不止修外观，直击老档弃坑病根（跨版本机关急救、顺老基地自然嫁接新版设施、15–30 分钟单点微任务留白、原样博物馆/好友遗迹保护与风化/接边/翻新并列选择，保留创作主权与 2–3 句设计取舍说明）；“施工途中安全停工提醒”降格为可选生存/SMP 辅助小功能，不束缚创造创作。
  - **支柱 B · 创造建筑结构升维与痛点减负（Creative Remastering）**：聚焦创造建筑师真实苦力（空壳内饰、烂尾背面、地形咬合、几十栋配角街区变奏、斜向/弧形结构）与从 `//replace` 换皮跃迁至结构升维；不建易误报的通用审美告警阈值（删灯阵/空地比/双极阈值/0.08 固定线与过早 `surfaceField`），靠 `pilot_bay` 样段先验 + 精炼中文大师工艺卡 + 局部同机位对照 + 按需 `style_donor` 与显式 `keep_as_is` 停手权稳住质量。
  - **支柱 C（第三支柱）· 活体世界与作者演进记忆 × 示范迁移层（Living World & Craft Memory）**：抗模型通胀的复利护城河，分三阶段务实落地——① **现阶段（C0–C1）**从首轮提交即强制留存结构化机器证据（源现场身份含实体/容器、逐格分组差分、保护/否决/隐藏状态与验收回执）；② **开拍前（1 月中旬）**跑通跨会话手改续接与**“改前 / 改后 / 别这样改”三元组示范迁移**（由工作台自动标出遇到薄共墙/门洞/机关/拐角不能照搬的例外）；③ **开拍后（D3）**仅在跨工程确实出现重复解释痛点并经配对验证有效时，再升级跨工程长期偏好提炼与个人示范库。
- **社区反例与架构硬红线**：
  - **绝不整目录复制数 GB 存档（避开 Voxy / Distant Horizons 等大杂烩目录）**：现阶段（1 月底开拍窗口）维持原件只读与原位投影优先；D1 开放玩家明确批准的离线世界写入时，须在用户自备总备份前提下，通过 `session.lock` 离线独占 + 读大于写 + **仅对本次实际触及的极少数区块文件做单文件原子替换与局部快照回滚**（绝不承诺固定“数 MB”，绝不触碰或清理第三方 Mod 目录；跨文件半提交窗口未解前不放行跨文件直写）。
  - **经典跑酷 / RPG / 小游戏规则与关卡翻新归 `Post-v1.0`**：社区实证碰撞箱与命令/数据包改坏风险极高、主城抹除彩蛋易招骂；v1.0 仅按 ID 将命令方块系列、结构方块、屏障、光源方块纳入硬红锁，保障纯视觉翻新安全。
  - **统一写入货币与防静默误绿**：冻结 `VersionContext`（单接 `4671`）、`DimensionId`、`CoverageState`（严格分离数据状态与边界来源，未知绝不当空气或自动豁免）、`SiteIdentityDigest`（纳入实体/容器摘要）、唯一写入货币 `GroupedPatchArtifact`、`PatchMaterializationImpact`（原稿可诊断，截剩残稿绝不可冒充原稿通过）、`GroupToggleState`（临时隐藏与永久否决彻底分离）与 `PlayerApprovalBinding`（MCP 禁改玩家保护与审批开关）；同步清零 12-29 实测抓出的 6 项 P0 误绿漏洞（64 条旧伤截断吞新错、虚构方块放行、65536/空数组解包截断、BE 哈希缺失、`update-shape` 漏排 `READONLY`、`trialRevertGroup` 漏查保留组承诺）。
- **唯一 30 天开拍冲刺与长期 D/E 边界**：将瘦身后的里程碑 C 对齐为 **2026/12/30 → 2027/01/29–30 开拍首发视频**（4 个开发周 + 1 个冻结试录周，预留 11–18 小时人工集中验收；补齐 12/30 实机性能基线并优先修复 `mesher.ts` 局部框全图重扫 3.0s 瓶颈）；**坚决将 `16³` 全图分页、Java `1.18+` 多版本全矩阵、`.mca` 写回、Mod M2 静态渲染、Tauri v2 薄壳与常驻 RCON 真机池移出当月窗口**，待开拍与真房主闭环后按真实阻塞逐项解锁 D1–D4 与 E。详见统一后的[主实施蓝图](IMPLEMENTATION_PLAN.md)。

### D-30 · Wave 1–2 中期复盘止血、蓝图文字读取开关与命令方块分级（2026-12-30）
- **产品本位**：一切功能取舍与验收以真实玩家使用时的可靠性与顺手度为唯一标准，宣传视频仅作成果展示，绝不为录屏凑伪闭环。
- **蓝图游戏文字全局可选读取（`GlobalWorkbenchSettings.allowAiBlueprintTextRead`）**：默认关闭（防陌生第三方地图间接提示词注入），玩家可在全局设置中一键开启（适用于自己建造的老存档）；开启后 AI 仅能通过 `inspect_space(mode="point"|"query", includeText: true)` 按需截断只读获取告示牌/书本/物品自定义名/命令方块文本，结果强制附不可信数据声明；脚本沙盒始终只接收脱敏底座（封死 P0-09 日志泄原文），服务端红锁、权限护栏与 `PlayerApprovalBinding` 始终由代码层强制兜底。
- **命令方块与技术方块智能分级**：含非空 `Command`、`auto: 1` 或紧邻红石/活跃命令链的命令方块（以及含 `name`/`target`/`pool` 的结构/拼图块）始终默认 `RED` 硬锁；**孤立空指令装饰块**（如创造模式的服务器机架）在 `creative_landmark` 下默认 `GREEN` 可编辑并在分析摘要明示，在 `survival_base` 下保守保持 `RED`；`barrier` / `light` 默认 `RED`。GameTest 真机只拦截真正活跃的命令/控制块，空装饰块剥离 BE 后允许正常进入仿真，同时严格白名单校验挂画 `variant` 封死 `.mcfunction` 命令注入。
- **玩家手改承接策略（默认提醒不强锁，加锁按需显式指定）**：玩家确认实景手改后，必须把真实方块状态与附属数据并入工程工作底稿（保证续改/导出保留手改且材料单不重复计料），但默认采用 `protectMode: "advisory"`（仅在工程摘要与 `syncHeader` 提醒 AI 尊重风格与示范意图、不强制上红锁，防止玩家在旁边空地搭建的临时示范样板被锁死）；仅当玩家显式要求锁定（`protectMode: "lock"`）时才挂 `RED` 红锁。

### D-31 · 里程碑 D1 单版 1.21.11 离线 `.mca` 外科手术式局部直写定稿（2026-12-31）
- **绝不整档复制、绝不碰第三方 Mod 缓存、绝不向 MCP 暴露直写**：MCP 严守 9 工具上限且禁止 AI 写盘；直写仅由玩家独占 REST（WebUI CSRF / `X-Renoblock-Player-Secret`）或 CLI（`renoblock world writeback / status / recover / rollback`）按“两步 `preview` 加密摘要 → 确认自备总备份 `--confirm-backup` → `commit`”触发，仅对命中单 `.mca` 文件做局部备份快照至 `<projectDir>/world_backups/<txId>/`，对 `voxy/` 与 `DistantHorizons` 仅做只读检测与中文提示。
- **三道实机验收门禁**：
  1. **离线双向独占 `session.lock`**：Windows 走零编译 `.NET FileStream(OpenOrCreate, ReadWrite, FileShare.None)` + `Lock(0, Int64.MaxValue)` 写入 3 字节 `☃`（`0xE2 0x98 0x83`），POSIX 走与 OpenJDK `FileChannel.tryLock()` 同表互斥的 `fcntl.lockf`；父进程异常退出自动 EOF 释放且按原版语义保留 `session.lock`。已实机对抗真实 MC `1.21.11` 服务端验证双向拦截成立。
  2. **读大于写安全集合 + 窗口级漂移拦截**：严守 `level.dat` 与改动区块双 `DataVersion=4671`、`Status="minecraft:full"`、单 `.mca` 文件、不越初始 `worldBounds` 扩框、并在持锁内做**整栋提取窗口（`worldBounds`）级防覆盖比对**（选区框外同 `.mca` 游玩 0 冲突，框内任意相邻新放按钮/火把/方块都会提前拦截引导 `reconcile_live`）；零改 `entities/`/`poi/`（内置 1.21.11 完整 BE/POI 拦截表含铜箱/置物架/铜傀儡雕像/4 种炼药锅/8 种避雷针，并实扫活档 `entities/`、`poi/`、`block_entities` 与 `level.dat` 单人玩家站位；合法放行原版 0 字节空 `entities/`/`poi/` 占位区）；未改区块槽位（含无关 `.mcc`）原样扇区字节透传，改动区块清除 `Heightmaps`/`isLightOn=0b`/`BlockLight`/`SkyLight`（保留边界纯光壳）并精准滤除改动坐标过期 tick，已实机验证 MC `1.21.11` 自动重建 4 张高度图并无缝跨区传播边界方块光（`15→14`）。
  3. **同卷安全替换、三态崩溃恢复与零后台轻嗅探**：Windows 走 `.NET [System.IO.File]::Replace($tmp, $target, $sameVolBackup, $true)`（底层 `ReplaceFileW(..., REPLACEFILE_IGNORE_MERGE_ERRORS)`，传同卷备份避开 `1176` 删原档风险），维护 `prepared → staged → replacing → committed / aborted / rolled_back / manual_intervention_required` 状态机，替换前后均在持锁内跑双层回读验货（全 1024 槽未改载荷哈希 + 修改体素/提取器 1:1 校验）；守护进程启动只告警不静默写盘，显式 `recover` 遇未知第三哈希坚决拒绝覆写，显式 `rollback` 仅在活档哈希未变时放行文件还原（否则指引 `reconcile_live`）。玩家游玩归来不自动静默重载、不做后台常驻轮询，仅在切回窗口（≥15s 节流）/工程切换/`overview` 时对当前单工程跑 `<0.3ms` `stat`+4KB 区块时间戳头轻嗅探（过滤同区域别处游玩误报），通过非阻塞同步条一键对账并入，WebUI 右侧补齐极薄 D1 预览/写回/回滚卡片与“先退回标题画面”直白指引。

### D-32 · D1 独立审计止血、活档续改闭环与巨构整城战略提级（2027-01-01）
- **D1 止血与续改可用性前置（先清零再开 D2）**：按 [D1 独立审计](D1_AUDIT_CODEX_20270101.md) 与 [真实存档与蓝图差异审计](WORLD_VS_BLUEPRINT_AUDIT_CODEX_20270101.md) 全部实跑反例，在开 D2 前集中清零 8 项 P0（物理路径/联接/硬链接身份绑定、严禁信任日志绝对路径、跨进程工程锁防双实例覆盖保护、替换前后与缺失恢复保全第三版本、回滚单次读验+`rolling_back` 可续做+未决事务禁删工程、跨工程切页同步清态与显式 `txId` 恢复、损坏段严禁按空气重写、真实实体体宽/挂画 4 向表/框外附着支撑/回滚现场复查与执行端硬检 `capabilities.worldWriteBack`），同步打通 P1-09 稳定现场内容摘要/写后推进已交付基线/保留 `cave_air`/`void_air`、历史回看彻底独立于今日分组开关、日常状态降噪（麦子/活板门/牲畜/箱内补货不阻断续改）、按实景扣减已建格的剩余施工材料单、以及标题栏三色「存档可用性指示器」（绿/黄/红，服务端按物理世界聚合经 SSE 更新，切工程不置灰标签）。
- **务实本机权限边界（拒绝“攻击面不明的防御”）**：MCP 严格保持 9 工具零写盘，且 MCP `export_delivery` 实路径排除关联存档目录；浏览器端沿用隐形 CSRF 防跨站请求；正式写回/恢复/回滚须玩家在界面或 CLI 显式确认。不在 Renoblock 内制造反人类的本机 PIN/密码弹窗——若用户主动给外部编码宿主开放了本机任意终端执行权限，系统级隔离由宿主沙盒与操作系统负责。
- **产品承诺统一与活档组织定型**：统一修正 `ARCHITECTURE.md` 与 `UI_DESIGN_SYSTEM.md` 中过时的“只写独立副本不改原档”冲突表述，全部对齐 `D-31`（玩家自备总备份 + 显式批准后仅对单 `.mca` 外科手术局部直写 + 局部备份回滚）；正式定型「一个物理存档 = 一个工程（内含多个工区 + 一条统一时间轴）」「2D 存档总览选址（观察范围 ≠ 施工范围）」与「生存分散改造的命名多子区 `.litematic` 一次对位优先试验（未达标回退单文件带原点与参照点）」。
- **巨构与整城改造从 `Post-v1.0` 正式提级至 D3 核心验证**：按玩家核心竞争力裁决与 `512×128×512`（256 栋楼、16 窗 vs 错位 25 窗逐格一致、峰值 255 MiB）试算证据，将 Greenfield 级整城/巨构多窗口索引、全局差量叠加与多尺度 Agent 执行循环从 `Post-v1.0` 冰柜正式提级入 **D3 核心验证**；D2 阶段即让坐标、工区、版本与差量模型支持多窗口扩展。

### D-33 · 里程碑 D2 声明式多版本（Java `26.2`）与多格式（`.schem` / `.nbt`）定稿（2027-01-01）
- **真实独立版本快照，严禁跨版伪继承**：通过通用脚本 `scripts/build-mc-snapshot.mjs` 从 `misode/mcmeta@26.2-summary` 与 MIT `net.minestom:data:26.2-rv3` 生成独立离线快照 `data/mc-26.2/`（1,196 方块、203 项物理谓词、2,689 规则、1,537 物品），并纳入单包 `pack-single-pkg.mjs` 发布清单。`packages/io/src/snapshot.ts` 建立统一 7 项能力注册表（`loadVersionSnapshot` / `assertVersionCapability`）：Java `1.21.11`（`4671`）全 7 项开启；Java `26.2`（`4903`）仅开启 `identify / readOnly / sameVersionEdit / render / blueprintExport`，**`worldWriteBack` 与 `liveActionVerify` 严格维持 `false`**（隔离 Java `26.1+` 维度目录迁移与未实机验证的 `26.2` GameTest）；其他版本（如 `1.16.5` `2586`、`1.20.1` `3465`、`26.1` `4780`）诚实停留在只读识别，绝不伪造编辑能力。
- **三格式无损编解码与诚实损耗门禁**：在保留 `.litematic` v7（已实测 `地下之家.litematic` `dv=4903` 负尺寸与 28 组挂画双坐标差异无损回环）基础上，新增 Sponge `.schem` v2/v3（`schem.ts`，含 varint 校验、`Offset`/`WEOffset`/`Biomes`）与原版结构 `.nbt`（`structure-nbt.ts`，严格保留稀疏 `VoxelPresence.UNSET ≠ AIR` 与 `palettes[]` 多调色板）及统一调度层 `blueprint.ts`。工区按原格式落盘 `source/base.<ext>` 防中间转码丢数据；任何格式不支持源字段（计划刻、`UNSET`、跨版/改尺寸 `Biomes`、编辑后无法保留的备用 `palettes[]`）时，默认抛出 `EXPORT_FORMAT_LOSSY_BLOCKED` 并在 WebUI 明示供玩家切换 `.litematic` 或显式确认 `allowFormatLossyFields: true`。
- **渲染、核心、守护进程与前端全链路多版本解耦**：`core`、`render/mesher.ts`（确保 `26.2` 新半砖/墙/花绝不误剔邻面）、`daemon`（含 `script-worker`、`gametest`、MCP 维持精确 9 工具）与 WebUI 首屏/弹窗/导出区全部按 `ir.dataVersion` 路由；`resolveDimensionSubdirs` 补齐 `dataVersion >= 4780`（Java `26.1+`）全维度迁移目录解析，并在 `packages/contracts` 预留 `WorldWorkzoneSpec` / `MultiWindowDeltaRef` 为 D3 铺路。

### D-34 · 里程碑 D3 整档施工围栏、三档区块模型、多线程 2D 总览与分步直写定稿（2027-01-02）
- **一档一工程 + 0 坐标整档导入 + 区块全高施工围栏（吸收 [Codex D3 开工前审计](D3_PLAN_AUDIT_CODEX_20270102.md) P0-1/2/3/5）**：
  - 顶层工程严格分两类：蓝图（`.litematic` / `.schem` / `.nbt`）维持 1 文件 = 1 工程；本地存档按规范化真实目录身份去重，**1 个物理存档 = 1 个工程**（导入阶段彻底移除 X/Y/Z 坐标必填项，首开按「上次有效地点 → 同维单人玩家位置 → 带维出生点 → 密集已生成区代表块 → 原点/空态」确定性定位）。
  - 外层**区块施工围栏（`ChunkWorkScope`）**以按维度存储的 `16×16` 区块位图集合表达（Y 轴全高度、左键拉框合并连通岛/右键擦除且对含未写回改动区块弹出保留或撤销二选一），与内层体素级**重点区域规则（`ZoneIntentRule`）及批注（`ZoneAnnotation`）**彻底解耦正交。大围栏（如 `2000×2000`）仅存轻量区块位图，绝不整片物化单体素数组；保留现有单窗口 `CanonicalVoxelIR` 与 `GroupedPatchArtifact` 作为局部计算内核，世界扩边须读真实邻区并逐格裁决权限，严禁沿用蓝图补空气给绿锁。
  - **局部不可变基线 + 唯一时间轴 + 严谨对账**：底层原貌以磁盘只读 `.mca` 为源，改动按世界绝对坐标存入稀疏差量表并保留触及区局部不可变基线（用于三方对比 `L/B/P`），手改轻嗅探覆盖「活跃窗口 + 全部未写回及移出围栏保留的草稿 + 待施工片 + 未决事务 + 围栏外关键依赖」。
  - **AI 自动补框防绕过铁律**：仅在玩家显式预授权（相对“严格围栏”可选开启）时，允许 AI 在当前授权周期内对**累计新增不同区块总数 `|U ∪ (C − S0)| ≤ 2` 且直接四邻接原始围栏 `S0`** 的绿灯稳定区块自动补框（2D 虚线高亮并支持撤回）；撤回、重试、换会话、换模型均不重置配额，超额或贴近保护区走提案确认，绝不扩入黄灯/红灯区块，且补框绝不触发游戏预生成。
- **三档区块状态极简模型与生存拆基岩全链路封堵（P0-4 / P0-10）**：
  - 全仓统一共享三档区块资格判定（读层解码与施工资格严格分离，禁止旧格式实心段读成空气或无版缺省伪造 `4671`）：
    1. **🟢 绿灯（完整稳定可施工）**：同版 `Status=full` 且无 `below_zero_retrogen` / 非空 `UpgradeData` / 错槽 / 坏段；已完整且无补生成挂起的 `blending_data` 区块与已升级的稳定老超平坦均归绿灯不误杀；
    2. **🟡 黄灯（未探索 / 半成品 / `below_zero_retrogen` / 旧格式未升级）**：整块临时只读，2D/3D 照常展示已有地表/旧基岩并允许画线路预留及列出最小跑图区块，绝不把未知层当空气、绝不代跑预生成或修改升级标志，玩家进游戏加载保存后重读自动升绿且不阻挡远处绿灯区施工；
    3. **🔴 红灯（损坏 / 错槽 / 异版异常）**：硬保护只读、原样保全。
  - **生存拆除可行性与放置可行性分离（`P0-10`）**：不在 `Y=0` 画死线，而是全链路（`locks`、`script-ctx`、`auditSurvival`、`Recycle-First` 材料单与交付复核）独立封堵生存模式清除或替换已有 `minecraft:bedrock`（不受关闭材料过滤/换组/换格式绕过，且排除出回收省料）；原版已替换为深板岩后按深板岩正常施工。
- **多线程 WebGL2 2D 总览与光照闭环（P0-8，净室超越 `mcaselector`）**：
  - 后端 Node `worker_threads` 瓦片池（默认并发 `min(availableParallelism()/2, 内存与IO安全上限)`，开放玩家手动调节）+ `128²/256²` 小瓦片 + 完整分层缓存键 + 离屏自动取消 + 无原生依赖本地分片缓存；超远景仅读 `.mca` 4KB 偏移头秒出轮廓，提供地表 / 洞穴去顶（下界默认） / Y 切片三档视角。
  - 统一建在 WebGL2 上：GPU 实时西北向零接缝坡度阴影 + 轻量 2D 洼地接触 AO + Beer-Lambert 水深衰减与弱水底阴影 + 1–2 跳玻璃软透视 + 特性 A（拉近 4→12 px/block 从均色平滑淡入 `TEXTURE_2D_ARRAY` 真实顶面贴图，自适应自定义资源包）。
  - **2D/3D 共享昼夜与真实光数组语义**：严禁把合法省略 `BlockLight`/`SkyLight` 数组的完好段当脏光重算，严格转换 `nbtify Int8` 标量；仅对 `isLightOn=0`（如写回原档后尚未进游戏）、损坏光层或叠加未写回活跃 `WorldDelta` 影响区（三轴 ±15 格方块光及屋顶变化天光柱）执行纯 TS 局部光照估算兜底，确保写回后与未写回预览在 2D 夜景下均不发黑、不残影。
- **D3 分步解绑（D3-A1 → D3-A2 → D3-B）、诚实多文件恢复与维度/工具务实边界（P0-6 / P0-7 / P0-9）**：
  - **D3-A1** 率先交付「整档一档一工程 + 区块围栏 + 多线程 WebGL2 2D 总览 + 局部施工/导出 + T2 小城跨窗逐格对照」，主世界/下界/末地三维度只读/2D/3D/蓝图导出全开（执行层同步收紧新直写仅放行已真机验证的主世界，不影响旧未决事务恢复）。
  - **D3-A2** 独立跑通真机小实验（T4/T5/T6/T7）后逐类解封直写：多 `.mca` 对外只承诺**「离线独占、逐文件同卷替换、整批可核验恢复」**（备份键区分 `维度+region/poi+坐标`）；严禁单靠置 `Valid=0b` 或清空删段同步 `poi/`（1.21.11 `PoiSection.refresh` 按坐标复用旧记录不比类型），须走精确差量同步与逐类白名单 BE（含 1.21.11 铜箱共用 `minecraft:chest` BE 映射）真机验过一类放行一类；下界/末地直写须经各自真机实测后再开。
  - **MCP 工具数务实化**：D3-A 维持 9 工具兼容（清理模型侧无权参数如 `permanentReject`）；后续凭双宿主实测数据决定是否独立拆出只读 `world_map`。
  - **里程碑 E 专门承接 WebUI 全面优化**：集中打磨交互、视觉、文案与特性 B（先平滑缩放到匹配比例并淡出标注/拉帘叠层、保持同昼夜状态，再播连续二渲三/三渲二过渡动画）。
