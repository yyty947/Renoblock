# Renoblock 原创技法卡：生存物理、四档锁与审计纪律

## 一、四档物理拓扑锁（由 `materialize()` 强制执行）

先调 `inspect_space(mode="locks")` 或 `inspect_space(mode="point")` 查清精确状态与锁因，顺着权限分层设计：

- **`RED`（代码 `5` · 绝对禁碰）**：容器（箱/桶/潜影盒/漏斗/熔炉/发射器等）、红石元件（粉/中继器/比较器/活塞/侦测器/铁轨/讲台/音符盒等）、农田作物、Mod 方块、床/传送门/刷怪笼、实体格，以及用户在 WebUI 画的 `locked` 框和 `propose_plan` 登记的 `strict` 地标。
- **`YELLOW`（代码 `4` · 同碰撞/同态围护）**：允许严格 1:1 保持碰撞与功能的原地换皮（`ctx.swap` / `ctx.safeSet`），包括村民交易摊位 `y+1` 挡板与顶棚（`villager_stall_y1:*` / `villager_stall_ceiling:*`）、生物围栏/盔甲架地板、活塞链/QC 伴生楼梯、挡水木门，以及**功能性水体**（海平面以上瀑布、农田水渠、气泡柱、室内池、红石水路、实体水格）。
- **`ORANGE_RESKIN`（代码 `3` · 惰性实心换皮）**：红石支撑传导墙、挂画/告示牌背墙、**干湿交界防水实心壳（`fluid_retaining_wall` / `fluid_floor`）**与可推动活塞链外壳（仅放行 MC `NORMAL` 推反应惰性实心块，**严禁南瓜/西瓜/黑曜石/方块实体/带釉陶瓦/黏液蜂蜜/重力块**；`climbing_wire_cutoff_air` 原为实心可换皮、原为空气死锁）。
- **`GREEN`（代码 `0`）/ `CUSTOM_STATE`（代码 `2`）**：可自由改建。**注意：水下建筑外围的大片开阔环境海水已开放为 `GREEN`**（方便搭海床斜撑、隧道环箍与外骨架），但贴着干燥室内/红石腔的实心防水外壳依然严格受 `ORANGE_RESKIN` 保护，绝不会被凿漏！
- **无方块实体功能块提醒**：`crafting_table`、`bookshelf` 等不含 NBT 的功能块默认是 `GREEN`，在保留原功能的任务里建议开局直接调 **`ctx.protectBlocks(["crafting_table", "bookshelf"])`** 一键加软锁！

## 二、硬性生存审计项（`auditSummary.passed` 必为 `true`）

1. **26 邻接防悬空（已排除自然树叶承重）**：所有新增人工方块必须连回真实地面或结构本体，**搭在自然树叶（`persistent="false"`）上不算接地，会报 `FLOATING_26ADJ` 硬错**！
2. **垂直/侧向依附硬检（`UNSUPPORTED_ATTACHMENT`）**：吊灯、铁链、火把、地毯、告示牌必须直接贴在合法承重面上，推荐直接用 **`ctx.placeAttached(...)`** 一次校验支撑再落块。
3. **墙附着方向**：`wall_sign` / `wall_torch` 的 `facing` 指向**朝外空气侧**，背墙在 `anchor - facing`（例如 `facing="west"` 背墙在 **`x+1`**）。
4. **容器开盖与悬挂实体**：箱子正上方禁放 `isRedstoneConductor` 实心块（用 **`ctx.isChestLid(x,y,z)`** 一键判断）；潜影盒留开盖面；床旁留重生格；挂画/展示框背墙不可删、正面不可挡。
5. **岩浆与明火防火（`LAVA_FIRE_HAZARD`）**：用 **`ctx.isNearLava(x,y,z)`** 避开岩浆 `dy=0` 四邻、`dy=1` `3×3` 与未封顶 `dy=2` `5×5` 点火包络。
6. **村民交易格完整性（`VILLAGER_STALL_BREACH`）**：禁窒息、禁拆 `y+1` 挡板、禁堵工作台上方交易窗、禁拆顶棚。
7. **创造块与树叶凋零**：`survival_base` 禁放创造块；新放 `*_leaves` 自动补 `persistent="true"`；`USER_BANNED_BLOCK` 为硬报错。旧房固有缺陷已自动归入 `inherited_warnings`。

## 三、高效验收与零漏改自检

- 每次 `script_apply` 后核对 `diff.totalChangedVoxels`、`topReplacements`、`blockedOpsCount`、`auditSummary.builtAreaDarkSpots` 与 `lightDiag`；若怀疑漏换某方块，直接调 `inspect_space(mode="query", blockIds=[...])` 秒查剩余精确坐标。
- 全组收尾时调一次 **`manage_groups(action="trial_revert_all")`**，一条指令验清所有分组独立退回零回归。脚本语法细节与全部函数签名统一见 `get_guide(topic="api_cheatsheet")`。
