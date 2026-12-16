# Minecraft 资源包工具赛道 · Gate 1 快速排雷报告（分支隔离调研）

- **调研时间**：2026-12-13 01:03 – 01:13（约 10 分钟，严格遵守 `indie-demand-research` Gate 1 预算）
- **隔离位置**：`temp/alternative_product_research/gate1_screening_20261213.md`（不触碰主对话任何源码或产物）
- **访问限制说明**：本轮为 Gate 1 公开网络快筛，未登录 `bonemeal.io` 付费账号或 Discord 内部频道实测其 Autogen 像素质量与用户抱怨原帖，相关细节留待用户确认后在 Gate 2 靶向核实。

---

## 一、通过 Gate 1 排雷的 2 个候选（【允许立项】——仅获准申请进入 Gate 2 取证）

### 候选 A（用户自带想法 · 经 `XuTrain/PBREditorX` 实查复判）：离线本地“方块语义感知”PBR 贴图工坊（Java `LabPBR 1.3` + 基岩官方 `Vibrant Visuals / RTX`）

- **【2026-12-13 01:35 复判熔断更新】**：实查开源项目 [`XuTrain/PBREditorX`](https://github.com/XuTrain/PBREditorX)（GPL-3.0，v0.25.0，2026-11-28 发布）及 [`docs/ai-takeover.md`](https://raw.githubusercontent.com/XuTrain/PBREditorX/main/docs/ai-takeover.md) 后确认：
  - 该项目**已完整实现与候选 A 高度重合（85%–90%）的核心方案**：本地颜色簇量化（<=24 组编号蒙版+像素边界）+ BYOK 视觉模型输出 `v2` 语义工作单（`coat/relief/emit`、`masks ∩ box`、发光防误判依据、三档思考开关）+ 本地精确编译 LabPBR 1.3（金属码/F0/孔隙/SSS/Alpha=255）+ 游戏内真实模型/UV/CTM 视差预览 + 外部 GLSL 光影多通道预览 + Mod 命名空间与纯 N/S 无原色附加包导出。
  - `PBREditorX` 仅剩两处边界未覆盖：① 不支持整个资源包批量自动队列（仅单对象 <=64 帧）；② 绑定 Java 1.21.1 NeoForge，不支持基岩版 `Vibrant Visuals`（`_mer` + `texture_set.json`）。但这两处又受 `bonemeal.io` 与 `JE2BE` 夹击，不足以支撑另起炉灶重做完整 PBR 编辑器。
- **修正后最终裁决**：**【就地处死】——已有高度成熟的开源直接竞品 `XuTrain/PBREditorX`（GPL-3.0, v0.25.0）覆盖 85%–90% 核心功能且拥有游戏内原生模型/GLSL 预览优势，另起炉灶属重复造轮子**（若未来确有基岩 `Vibrant Visuals` 或整包批处理需求，最多做轻量化下游转换/CLI 配套或参与上游贡献，不独立立项重造编辑器）。

*(以下为初筛原始记录留档)*

- **目标人群与一次完整任务**：MC 资源包作者、光影/基岩 `Vibrant Visuals` 爱好者；导入一套现有资源包 ZIP → 按 Minecraft 方块物理语义（识别矿石结晶/金属铆钉/自发光炉膛/石砖凹槽/生物群系灰叶）批量生成法线/高度/粗糙/金属/发光层 → 本地实时 3D 光影/POM 预览微调 → 一键导出合规的 Java `LabPBR 1.3`（`_n`/`_s`）与基岩 `Vibrant Visuals`（`_mer` + `_normal`/`_heightmap` + `.texture_set.json` + `manifest.json` `"pbr"` 声明）双端资产包。
- **开始/截止/实际用时、访问限制**：2026-12-13 01:03–01:08（约 5 分钟）；未登录 `bonemeal.io` 付费区与 Discord 内部频道，未实跑原生 LLM 对 PNG 四通道逐像素编码对照（原因：主流文本/多模态 LLM 无法直接无损输出严格位编码的 LabPBR `_s` Green=230..255 硬编码金属表与 Alpha=255 非发光反转通道，属已知结构边界）。

1. **AI/宿主之外的交付是什么？**
   - 严苛的四通道逐比特二进制 PNG 打包（Java LabPBR 1.3 `_n` 切线法线+AO+A通道POM高度、`_s` R光滑/G金属码230-255/B孔隙SSS/A发光反转；基岩 `Vibrant Visuals` `_mer` 粗糙度=`1-Smoothness` 反转、`.texture_set.json` 与 `manifest.json` `min_engine_version >= [1,21,120]` + `"capabilities":["pbr"]` 强制校验）+ 批量环面无缝 Sobel/高度场计算 + 实时 3D 光影/POM 预览与局部笔刷精修。
   - **关键技术利好**：不从 0 创作像素画，只需对已有贴图做物理材质语义分区（哪里反光/金属/发光/凹陷）并交由确定性编码器输出，**绕开了从零画 16×16 手绘纹理的死坑**。
   - 规范来源：`bonemeal.io` LabPBR/Bedrock 转换说明、Microsoft Learn Bedrock Vibrant Visuals `texture_set.json` & `manifest.json` 文档（2025–2026 公开检索）。
2. **不买广告的流量宿主、任务词、进入方式及规则限制**：
   - **关键排雷红线（2025–2026 规则实查）**：**Blockbench 官方插件仓库明令禁止以生成式 AI 为核心功能的插件**（`github.com/JannisX11/blockbench-plugins` 提交规范）；Modrinth 强制披露 AI 标签且禁止展示图含生成式 AI 图像；`r/Minecraft`（Rule 11）与 Planet Minecraft 禁硬广与强制付费墙。
   - **可行自然入口**：① 高意图长尾搜索词（`convert minecraft texture pack to LabPBR`、`Vibrant Visuals texture_set generator`、`offline bonemeal.io alternative`）；② GitHub 开源/免费本地基础版 + Planet Minecraft Tools / `r/minecraftRTX` / `r/shaders` / ShaderLABS 技术向实机前后对比视频展示（无付费墙基础转换 + 一次性买断/Pro 语义批处理与离线本地桌面端，或上架 BuiltByBit 工具区）。
3. **最强免费/付费替代的优势、缺口与迁移理由线索**：
   - **强直接竞品已存在（绝非蓝海）**：① 个人开发者闭源商业 SaaS **`bonemeal.io`**（免费档限 50MB / 2 项目，付费 **\$16/月、\$38/季、\$95/年**）已具备 LabPBR 1.3 Autogen、规范校验、实时 3D POM 预览、CTM `Patchwork` 与 Java↔Bedrock 转换；② 免费玩家端强替代 **`Complementary Shaders IntegratedPBR+`**（零配置运行时估算，但仅限 Java Complementary、无真正 POM 深度且不支持基岩版）；③ 免费开源替代 **`PBRify + chaiNNer`**（偏高清写实放大，配置繁琐）、**`Materialize`**（单张手工拉条、不懂 MC 包结构与 LabPBR/MER 打包）、**`Blockbench`**（偏单块手工绘制，不自动批量生成整包）。
   - **剩余具体缺口（也是唯一能打的切口）**：`bonemeal.io` 存在三大现实摩擦——① **\$16/月持续云端订阅 + 50MB 免费上限 + 本地离线能力锁在付费墙后**；② **Autogen 靠亮度/边缘启发式瞎猜材质**（不懂方块语义：容易把石头亮斑猜成反光镜面、漏掉矿石/熔炉发光像素）；③ **2025–2026 基岩官方 `Vibrant Visuals` 刚引爆存量包升级潮**（旧包没加 `"pbr"` 会直接被禁用官方光影，且 Java 开启 LabPBR 后会顶掉 Complementary 原版矿石硬编码发光，迫使整包补齐发光通道）。

- **裁决**：**【允许立项】**（但必须收窄为“**离线本地买断/BYOK + 懂 MC 方块物理语义分区 + Java LabPBR 1.3 & 基岩 Vibrant Visuals 双端零错导出**”，绝不能做成“又一个纯亮度算子普通法线生成器”。）

---

### 候选 B（另辟蹊径 · 零生成式 AI 社区排斥的高潜力黑马）：Mod 整合包贴图一键“资源包色域与画风对齐器”（Local Mod-Support Texture Harmonizer）

- **目标人群与一次完整任务**：玩 100–300 个 Mod 整合包（*Create*、*Farmer's Delight*、*Mekanism* 等）却想搭配风格化资源包（*Bare Bones*、*Pixel Perfection*、*Mizuno's*、*Excalibur*、*Stay True*）的重度玩家/整合包作者，以及做 Mod 兼容补丁包（Mod Support Add-on）的创作者。用户本地选择已安装的 Mod 文件夹/JAR + 目标资源包 ZIP → 工具自动提取目标包的材质族色域（石/木/金属/土沙/植物）、明度对比包络与离散色阶习惯 → 确定性批量对齐数千张 Mod 贴图的色彩、对比与色阶（**自动保护生物群系纯灰度叶/草、半透明玻璃、`.mcmeta` 动态帧与 UI/文字不损坏**）→ 本地实时拼墙对比 → 一键导出用户自用的本地兼容补丁包 ZIP。
- **开始/截止/实际用时、访问限制**：2026-12-13 01:08–01:12（约 4 分钟）；本轮仅核实竞品缺口与分发宿主规则，尚未做真实整合包玩家对“纯色域/对比/色阶对齐（不重绘线条）”的视觉接受度取证（留待 Gate 2）。

1. **AI/宿主之外的交付是什么？**
   - 批量解包 100+ 本地 Mod JAR（处理数千张贴图、命名空间与路径隔离，**只读本地、绝不分发第三方版权素材**）+ 自动区分方块/物品/GUI/生物群系灰度/自发光/透明通道/动态帧 + 感知均匀 `OKLab` 分材质族色彩与离散色阶迁移 + 本地拼墙实时预览 + 导出即用补丁包 ZIP。
   - **完全不是通用 LLM Agent 几句话能干好的事**（数千张贴图跨文件夹批处理、通道保护、实时可视化调参），且**核心零生成式 AI**——不仅绕开了“从零画像素艺术”的技术泥潭，还直接复用我们在本项目中已经跑通的 `OKLab/CIELAB` 色桥、材质族谱与透明/动态帧隔离经验！
2. **不买广告的流量宿主、任务词、进入方式及规则限制**：
   - **零 AI 禁令红利！** 因为核心是确定性色彩科学/图像处理工具（非生成式 AI 画图），**完全合法进入 Modrinth（工具/客户端 Mod）、CurseForge、GitHub、`r/feedthebeast`、`r/moddedminecraft` 与整合包社区**，且天然规避 MC 玩家社区强烈的反 AI 抵触情绪！
   - 高意图搜索词：`make modded minecraft match resource pack`、`bare bones mod support auto`、`minecraft mod texture palette matcher`。
3. **最强免费替代的优势、缺口与迁移理由线索**：
   - 实查 GitHub / Modrinth：目前**没有开箱即用的可视化“一键 Mod 贴图对齐目标资源包画风”工具**。
   - 现有免费替代全是高门槛或残缺方案：① 老 Mod **`AutoPalette`**（需手写 JSON 色表映射，停更且不自动分析目标包）；② 开发者手写 Python `Pillow + K-Means` 或 Aseprite 批处理脚本（普通玩家与绝大多数整合包作者不会写，且盲目量化会破坏树叶生物群系灰度、透明边与发光细节）；③ 苦等社区人工花数月手绘 `Create x Bare Bones` 兼容包（冷门 Mod 永远没人补）。

- **裁决**：**【允许立项】**（无强直接商业竞品、无反 AI 宿主禁令、技术确定性高且复用既有色桥资产；Gate 2 首要证伪命题：重度整合包玩家是否认可“只统一色域/对比/色阶而不重绘形状”的融包观感，以及是否愿意为桌面端/整合包批处理付费或买断。）

---

## 二、本轮直接排除（【就地处死】）的方向与死因清单

| 被排除方向 | 裁决与一句话死因 | 检索实证依据（2026-12-13） |
|---|---|---|
| **1. 纯文本/JSON 配置助手（写 `pack.mcmeta`、语言文件、战利品表、简单模型 JSON）** | **【就地处死】** 原生通用 LLM / Coding Agent 几句话就能直接生成并修复，无独立非模型壁垒。 | 违反 Model Horizon 硬门槛（无核心脏活交付）。 |
| **2. 1.21.4+ 物品模型升级器 / OptiFine → Fabric 转换器（CIT/CTM/CEM）** | **【就地处死】** 免费开源 Mod 栈已直接免转换兼容，且 JSON 转换脚本易被免费开源工具与通用 LLM Agent 替代。 | 免费 **`Continuity`**（直读 `optifine/ctm`）、**`EMF/ETF`**（直读 `.jem/.jpm`）、**`CIT Resewn Continued`**，以及开源免费转换器 **`VaniFine`**、`Misode` 生成器已覆盖主力场景。 |
| **3. 服务器资源包管理 / 自定义 GUI·HUD·负间距字体编辑器（ItemsAdder / Nexo / CraftEngine）** | **【就地处死】** BuiltByBit/Polymart 已有高度成熟的垂直商业工具扎堆，个人冷启动无清晰迁移缺口。 | 已有 **`NexoMaker`**（桌面端覆盖 Nexo/ItemsAdder/CraftEngine 菜单与物品）、**`FancyUI`**（游戏内拖拽 HUD/GUI 编辑器）、**`ResourcePackManager`**（自动合并+SHA-1+Geyser）、**`Kafal`**（Java→Bedrock 转换）及 Nexo 内置转换器。 |
| **4. 多资源包合并与冲突可视化挑拣器** | **【就地处死】** 100% 免费、本地浏览器直跑（零上传）的同类工具已经满大街，无付费迁移空间。 | 免费工具 **`CraftMC`**、**`WinterNode`**、**`Halvern Works`**、**`Itsme64`**、**`PackForge`**（Web 本地运行）+ 免费游戏内排查 Mod **`Resource Pack Conflict Inspector`**。 |
| **5. 独立 3D 资源包/PBR 预览器（仅预览不生成）** | **【就地处死】** 免费 **`Blockbench`** 与 **`bonemeal.io`** 均已内置 3D/POM 实时预览，单拆预览不足以支撑独立产品。 | `Blockbench` 原生支持 Bedrock Vibrant Visuals 预览；`bonemeal.io` 免费档内置实时 3D POM + 昼夜雾效预览。 |
| **6. 面向普通 Java 玩家的“纯自动法线/PBR 生成器”（不做语义与基岩双端）** | **【就地处死】** 免费光影自带 **`Complementary IntegratedPBR+`** 已满足绝大多数普通 Java 玩家，无需额外装包或付费。 | `Complementary` 零配置实时生成凹凸与高光，且零额外显存开销；轻度玩家迁移意愿极低。 |

---

## 三、强制人机断点（Gate 1 结束）

按 `indie-demand-research` 规程，本轮在此停下，**绝不自动进入 Gate 2 搜索或建 `evidence.json`**。请审阅上述 2 个 `【允许立项】` 候选与 6 个排除方向后明确告知：
1. 你希望把 **候选 A（语义 PBR + Java/Vibrant Visuals 双端本地工坊）**、**候选 B（Mod 整合包贴图一键资源包色域/画风对齐器）** 中的哪一个（或两个分开）推进到 Gate 2 靶向取证？
2. 或者你想补充新的约束/方向（例如更偏好一次性买断桌面工具、开源+Pro，还是面向国内玩家/国际社区）后再做一轮 Gate 1 排雷？
