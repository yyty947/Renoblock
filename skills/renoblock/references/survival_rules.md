# Renoblock 原创技法卡：生存物理、四档锁与脚本纪律

## 一、四档物理拓扑锁（由 `materialize()` 物理强制执行）

不要和保护锁硬碰硬，先查 `inspect_space(mode="locks")` 与 `ctx.lockAt(x,y,z)`，顺着权限分层设计：

- **`RED`（代码 `5` · 绝对禁碰）**：容器（箱/桶/潜影盒/漏斗/熔炉/发射器等）、红石有源元件（粉/中继器/比较器/活塞/侦测器/铁轨/音符盒/讲台等）、农田作物、Mod 方块、床/传送门/刷怪笼、实体占用格，以及用户在 WebUI 画的 `locked` 框（`user_zone_locked:*`）与 `propose_plan` 登记的 `strict` 地标（`user_landmark_strict:*`）。严禁删除或覆写。
- **`YELLOW`（代码 `4` · 严格同碰撞/同态围护）**：允许**严格 1:1 保持碰撞与功能的原地换皮**，包括：
  - 村民交易摊位 `y+1` 挡板与顶棚（`villager_stall_y1:*` / `villager_stall_ceiling:*`：同态活板门/半砖/玻璃板/墙/栅栏/全玻/惰性实心）；
  - 生物围栏/盔甲架地板（`mob_buffer:*` / `mob_floor:*` / `armor_stand_floor`）；
  - 活塞链/QC 伴生楼梯（`piston_push_chain_stair` / `qc_stair_reskin`，须全状态一致）与挡水木门（`fluid_wooden_door`，木门换木门且 5 态一致）。
  - 严禁拆空、堵塞交易窗口或压塌顶棚导致村民窒息/逃脱。
- **`ORANGE_RESKIN`（代码 `3` · 惰性实心原地换皮）**：红石传导支撑墙、挂画/告示牌背墙、防水实心壳、可推动活塞链外壳（`piston_push_chain_movable` 仅放行 MC `NORMAL` 推反应惰性实心块，**严禁南瓜/西瓜/黑曜石/方块实体/带釉陶瓦/黏液蜂蜜/重力块**；`climbing_wire_cutoff_air` 原为实心可换皮、原为空气则死锁）。用 `ctx.swap()` 可安全换皮，严禁换成空气/半砖/楼梯/玻璃。
- **`GREEN`（代码 `0`）/ `CUSTOM_STATE`（代码 `2`）**：可自由改建与塑形。

## 二、硬性生存审计项（`auditSummary.passed` 必为 `true`）

1. **26 邻接防悬空**：所有新增方块必须连回地面或基底，不得悬浮半空。
2. **垂直/侧向依附硬检（`UNSUPPORTED_ATTACHMENT`）**：吊灯、铁链、立火把、地毯、告示牌必须直接贴在合法承重面上——斜角 26 邻接**不算**合法支撑！
3. **墙附着方向反直觉提醒**：`wall_sign` / `wall_torch` 的 `facing` 指向**朝外空气侧**，其承重背墙在反方向 `anchor - facing`（例如 `facing="west"` 的背墙在 **`x + 1`** 而非 `x - 1`）。
4. **容器开盖与悬挂实体双查**：箱子正上方禁用 `isRedstoneConductor` 实心块（半砖/楼梯/玻璃/空气可正常开箱）；潜影盒保留开盖方向净空；床旁保留重生站立格；挂画/展示框背墙不可删、正面不可挡。
5. **创造块拦截与树叶防凋零**：`survival_base` 禁放创造模式方块；新放 `*_leaves` 自动补 `persistent="true"`（不要手动写 `"false"`）。
6. **岩浆与明火防火包络（`LAVA_FIRE_HAZARD`）**：岩浆源/流 `dy=0` 四邻、`dy=1` 的 `3×3` 与未封顶时 `dy=2` 的 `5×5`，以及明火周围 `3×4×3` 内严禁出现木/羊毛/树叶等可燃块（需用石/深板岩/玻璃彻底封隔）。
7. **村民交易格完整性（`VILLAGER_STALL_BREACH`）**：禁止头脚窒息、拆除 `y+1` 挡板、堵死工作台上方交易窗或拆掉遮雨/防雷顶棚。
8. **水密、冰道与气泡柱**：水下建筑外壳（`ORANGE_RESKIN` / `YELLOW`）只换全实心块，绝不凿半砖/楼梯/空气引发倒灌；保持冰道（`packed_ice`/`blue_ice`）与灵魂沙气泡柱水柱完整。
9. **用户禁材与外扩提示**：`USER_BANNED_BLOCK` 为硬报错（原坐标旧块豁免）；`OUTWARD_EXPANSION_OVERLAP_HINT`（生存水平外扩 >3 格）、`UNWAXED_COPPER`、`UNSEALED_PANE_DIAGONAL_GAP`、`UNSKINNED_EXTERIOR_PATCH` 应逐项核清。旧建筑原有缺陷由指纹自动归入 `inherited_warnings`，不会误伤你的翻新。

## 三、脚本规范、Linter 拦错与零漏改自检

- **导出与隔离限制**：必须具名同步导出 `export function renovate(ctx)`（禁用 `async`、`import`/`require`）；独立子进程 **18 秒**超时强杀；`expandBounds` 默认水平/`negY` 8 格、`allowLargeExpand: true` 48 格、`posY` 96 格，总体积硬熔断 **2,000,000 格**（且受工程 `maxExpandBlocks` 二次限制）。
- **静态 Linter 拦错清单**：语法错、`import`/`require`、缺 `export function renovate`、`async`、`ctx.rng() <`、`.props` 误用（除 `ctx.pick` 外）、死循环/反向步长循环、以及相对上次脚本缩水 >50% 的 `SCRIPT_TRUNCATED_SHRINK`；`Math.random()` 会触发警告，务必全程用 `ctx.rng("salt")` 或 `ctx.noise3D`。
- **防止“以为改了其实空改”**：每次 `script_apply` 后核对 `diff.totalChangedVoxels`、`topReplacements` 和 `blockedOpsCount`——若改数为 0 或大量被拦，多半是方块 ID 未含/误含属性、坐标偏移或撞上保护锁。
- **模块化分组与试退**：每个独立部位用 `ctx.inGroup("<部位>", ...)` 包裹，对改动面大的组调 `manage_groups(action="trial_revert", groupId=...)` 确认单退该组不会引发悬空或物理回归。
