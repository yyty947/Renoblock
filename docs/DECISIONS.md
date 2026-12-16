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
