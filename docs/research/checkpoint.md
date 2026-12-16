# Checkpoint — 候选 F：老版本 Minecraft 建筑/毛坯房现代化翻新工坊（开源 + LLM/Agent 协作）

- **当前阶段**：Gate 2 靶向取证完成（待校验 `evidence.json` 后由用户决定是否进入 Gate 3 或最小视觉原型）
- **隔离路径**：`temp/alternative_product_research/candidate_f_modernizer/`
- **用户确认原话与时间**：2026-12-13 02:47 确认研究候选 F；2026-12-13 02:50 放开检索上限并指示由 4 路 Hydrogen 子代理分头深挖 Q1–Q4
- **已解决的 4 项未知与判断变化**：
  - Q1（需求与反证）：主社区（`r/Minecraftbuilds` Rule 2 禁 AI、`r/MinecraftBuild` 痛批 AI 建筑教练、`r/GoldenAgeMinecraft` 抵制重渐变）对“AI 代改怀旧建筑”存在**致命级文化反感**；真实刚需集中在**老服主/多建筑旧档升级（BuiltByBit $200–$400+）与生存投影/毛坯精修**——**必须去“AI 代建”包装，转“确定性 0-Key 引擎为底 + 可选 LLM/CLI 审美总监 + 玩家高可控”**。
  - Q2（20 个开源 AI 建筑项目核查）：**未触发重叠熔断**——全网无工具能导入旧蓝图并做语义部件分割 + 红石/容器 NBT 物理锁 + 保轮廓翻新（最近似 `VibeSchem`/`WorldPrompt` 均缺语义分割与 NBT/红石锁）；但 `Crystalhihihi` 91 次实测证明纯 LLM 坐标循环耗资高达 ¥33/50 分钟，必须由程序扛体素解剖/算子编译/物理验证。
  - Q3（产品形态与 BYOK）：最终形态经用户明确调整为**待定（TBD）**（因 GPT/Claude/Gemini 等强模型多绑定在各自原生 Harness 如 Codex/Claude Code/Antigravity/Cursor 中使用；等效果机制与 LLM/程序分工确定后，再在「Skill+MCP/CLI」「独立应用」「游戏内 Mod」「内核解耦多外壳」间拍板）。纯 Mod 存在版本锁死（`CraftGPT` 26.1.2 仅 15 下载），Modrinth/CurseForge 仅托管 Mod 且须守 2026 AI 披露规范。
  - Q4（审美金律与雷区）：确立 5 条高收益安全升级与 5 大硬护栏（反 Block Vomit 限每面 <=2–3 近色簇、反 Hypixel Puke/活板门税、红石/内饰锁、防刷怪 Light>=1、无光影可读）。
- **关键 E ID**：支持 `E-01..E-04, E-08, E-11..E-16, E-19..E-21`；致命反证 `E-05, E-06, E-07, E-09, E-10, E-17`；规则 `E-18`
- **剩余预算**：不限（Q1–Q4 已全部收齐并落盘）
- **下一步**：运行 `evidence.py` 校验 → 向用户呈报 Gate 2 完整结论与产品定位修正建议，等待用户拍板是否进 Gate 3 或先跑 2–3 栋真实远古 `.schematic` 的极小视觉原型证伪“效果上限”
- **停止原因**：Gate 2 网页取证已答清全部核心决策未知；剩余核心未知（“翻新效果到底好不好看”）属实际操作验证题，不再继续搜网页
