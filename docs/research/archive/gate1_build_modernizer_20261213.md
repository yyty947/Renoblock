# 老版本 Minecraft 建筑/存档“自动化现代化翻新”赛道 · Gate 1 快速排雷报告（分支隔离调研）

- **调研时间**：2026-12-13 02:34 – 02:44（约 10 分钟，严格遵守 `indie-demand-research` Gate 1 预算）
- **隔离位置**：`temp/alternative_product_research/gate1_build_modernizer_20261213.md`（不触碰主对话任何源码或产物）
- **访问限制说明**：本轮通过公开网络检索核查 AI 建筑开源生态、老版本升级工具与 `Axiom` 免费替代边界；未访问需登录的私密社群或付费课程内部评价（留待用户确认后在 Gate 2 靶向取证）。

---

## 一、相关 AI 造建筑开源工具实查（2025–2026）

- 用户提及线索核实：`Ouranos`（SpigotMC 城市/村庄程序化生成插件 `Ouranos.jar`）；`PixelBuilder`（国内 MC AI 建筑共创社区“像素景构” `pixelbuilder.cn` 及建筑频道）。
- GitHub 活跃开源 AI 建筑 Skill / MCP 阵营：
  - `yimeng-YM/minecraft-build-design`（Agent Skill `SKILL.md`：给 Claude Code / Cursor / Codex，分析地形 + 生成建筑 + 3D 预览 + `.litematic`）
  - `SimoneRecchia/minecraft-schematic-lab`（MCP Server：自然语言规划多层建筑 → 输出 `.schem` + 3D 预览 + 材料表）
  - `CraftGPT`（WorldEdit 边界内 DSL 编译 + 无头预览自检闭环）
  - `mattzh72/minecraft-builder-skill`、`Crystalhihihi/minecraft-ai-building`、`AI-Builder-Minecraft`
- **关键生态空白**：上述开源项目 **几乎全部聚焦“Text-to-Build（从 0 凭空造新建筑）”**；全网目前没有一款专门针对“已有老建筑 / 1.7–1.12 远古蓝图与毛坯房”做**保留原轮廓 + 3D 部件语义识别 + 红石防毁锁 + 1.21 现代方块渐变/立面景深/灯光细节翻新（Build Remaster / Refiner）**的开源工具。

---

## 二、Gate 1 排雷卡（候选 F：老建筑自动化现代化翻新 & 毛坯房一键精修工坊）

- **候选、目标人群和一次完整任务**：
  - **人群**：持有 1.7–1.12 远古经典存档/老服务器主城的怀旧玩家与服主、借用 Planet Minecraft / GrabCraft 远古蓝图二创的建筑 UP 主、以及想把亲手盖的粗糙“毛坯火柴盒”一键精修外立面的普通生存玩家。
  - **完整任务**：导入旧 `.schematic`（含 1.12 前数字 ID）/ `.litematic` / `.schem` / 存档选区 → 确定性 3D 建筑部件语义分割（地基 / 外墙立面 / 转角柱 / 屋顶 / 门窗 / 旧光源 / 旧家具模式 / 红石与容器绝对保护锁）→（可选 BYOK LLM 充当建筑配色总监选定方案）在本地 3D 分屏视口切换三档怀旧保真度（L1 仅墙面渐变+现代灯光 / L2 +窗框百叶窗/去皮柱/细节小家具 / L3 深度材料换代），支持锁定任意房间或红石区不改 → 导出可直接在现代版本建造的 `.litematic` / `.schem` / 新存档副本（天然兼容候选 D 的整族材质换肤与去 Mod 降级）。
- **开始/截止/实际用时、访问限制**：2026-12-13 02:34–02:44（约 10 分钟）；尚未在 Gate 2 核实真实服主/建筑师对自动翻新观感容忍度与实际使用频次。

1. **AI/宿主之外的交付是什么？**
   - 1.7–1.12 历史数字 ID 扁平化解析 + 几万~几十万体素的确定性 3D 建筑部件语义分割（避免 LLM 吞海量坐标产生空间失明）+ 物理安全的现代建筑翻新算子库（单面外墙风化渐变、保留所有 `facing/half/shape/waterlogged` 状态、红石/箱子/机械 100% 零破坏锁、旧火把/旧家具精准模式替换）+ 实时 3D 左右分屏对比与局部保护框选。
   - **关键优势**：全部调用游戏现成现代方块，**彻底绕开“从零创作 16×16 像素贴图”的技术绝壁**；且纯确定性离线规则引擎即可跑出 L1/L2 翻新（BYOK LLM 仅作可选高层配色/风格顾问），大幅规避纯 AI 乱改与社区反 AI 排斥。
2. **不买广告的流量宿主、任务词、进入方式及规则限制**：
   - YouTube / B站 / `r/Minecraftbuilds` / `r/GoldenAgeMinecraft` / Planet Minecraft 上“翻新 2012–2015 远古建筑与童年老档”本就是常青高热度内容赛道；
   - GitHub 开源后，一条 30 秒“经典 2012 老木屋/老主城拉动三档翻新滑条瞬间变 1.21 精装（且保留原样轮廓）”的对比视频/动图在 B站、Reddit、Planet Minecraft 极易获得自然传播；高意图词：`modernize old minecraft build tool`、`upgrade 1.12 schematic modern blocks`、`auto texture gradient minecraft build`。
3. **最强免费替代的优势、缺口与迁移理由线索**：
   - `Bloxelizer` / `Schematicraft` / 原版 DataFixer：只做 1:1 机械 ID 映射，视觉效果停留在 2012 年；
   - **`Axiom` Mod（最强免费替代）**：提供顶级 `Gradient Painter` / `Noise Painter` / `Auto-Shade` 手动笔刷，但高度依赖专业建筑师自己的配色审美与大量手工选区涂刷、逐个修窗框与换灯光，对普通怀旧玩家、老服主和建筑小白门槛极高；
   - 现有 AI 建筑 Skill（`minecraft-build-design` / `minecraft-schematic-lab`）：只擅长从 0 造新房，缺乏对现有大建筑的保轮廓语义分割与红石无损精修能力。

- **诚实风险边界**：
  1. 审美下限容错极低（乱泼渐变或破坏极简风格会立刻劝退），必须以 **L1 轻度保轮廓+红石硬锁** 起步；
  2. 首版须限定在**单栋建筑蓝图或选区**，避免直接吞整张几百 MB 含自然地形的老存档导致边界切分失控。
- **裁决**：**【允许立项】**（可自然整合候选 D 的“材质全家桶换肤 + 去 Mod 降级”能力，与候选 E“乐高式分步施工说明书”并列为本分支最具潜力的双强候选）。

---

## 三、强制人机断点（Gate 1 结束）

按 `indie-demand-research` 规程在此停下，不自动进入 Gate 2 搜索或建 `evidence.json`。等待用户明确确认是否对 **候选 F**（或 **候选 E**）启动 Gate 2 靶向取证。
