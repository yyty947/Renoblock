# Renoblock 原创技法卡：屋顶、天窗与门窗净空

## 一、原版楼梯 `facing` 朝向速查表（写屋顶/牛腿/窗台必看）

> MC 楼梯的 **`facing` 永远指向“高背 / 靠墙的那一侧”**（即人走上楼梯面向的方向）：
- **斜坡屋顶（`half: "bottom"`）**：南坡朝南下水 → `facing: "north"`；北坡 → `facing: "south"`；东坡 → `facing: "west"`；西坡 → `facing: "east"`。
- **外墙倒楼梯托架 / 檐底收口（`half: "top"`）**：贴在**南墙外侧**的倒楼梯牛腿 → `facing: "north"`（靠北贴紧南墙）；贴北墙外侧 → `facing: "south"`；贴东墙外侧 → `facing: "west"`；贴西墙外侧 → `facing: "east"`。
- **外墙竖贴活板门百叶**：设 `open: "true"` 且 `facing` 朝**墙外**才会紧贴外墙。
- **自动连接态保障**：`materialize()` / `export_delivery` 会通过 2-hop `postEditSnap2Hop` **自动重算**玻璃板/铁栏/石墙/栅栏的 `north/south/east/west/up` 以及楼梯转角 `shape`（红/黄锁除外），无需手写冗长的连接态判断！

## 二、屋顶比例、裁边保护与实心底衬

- **长边走脊**：长方形屋主屋脊沿**长边**走；非平顶/非高塔建筑屋顶高宜占总高 **1/3–1/2**。
- **奇偶面宽对齐**：奇数宽（7/9/11）适配单开门与尖脊；偶数宽（6/8/10）优先双开门、双格平脊或非对称构图。
- **楼梯下垫实心底衬**：斜坡屋顶楼梯下垫实心底块，封死斜脊和转角 45° 透天缝；向外挑檐先 `ctx.expandBounds(...)`，檐底用倒楼梯/半砖收口。
- **裁边屋顶禁忌**：蓝图某侧贴着裁切边界导致屋顶原本不完整时，勿盲目 `recladAndExtendRoof(..., { extendEaves: true })` 硬推越界，改用 `ctx.copyState` 仅延展完整一侧挑檐。

## 三、严禁铺死玻璃天窗（`skylight_deck`）

- 检查 `compactSkeleton.stories` 的 `floorTag: "skylight_deck"`（玻璃占比 `>= 40%` 且 ≥4 格），未经玩家要求**严禁铺成实心地板**，只优化外圈框梁与扶手。

## 四、门窗净空、无伴生材与地下/水下纪律

- **开洞前先查墙后净空**：用 `inspect_space(mode="slice")` 查窗台与窗高层墙后 1–2 格；若紧贴楼梯、箱子、床、熔炉或红石，**禁内凹**，改向外贴 1 格窗套。
- **无配套楼梯/半砖方块族**：`*_concrete` 与 `*_terracotta` 无楼梯/半砖/墙，`iron_trapdoor` 需红石供电才竖立；现代/浅色风可配 `smooth_quartz` / `smooth_stone_slab` / `polished_andesite` / `polished_diorite` / `cut_sandstone` / `prismarine_brick` / `iron_bars` / `birch_trapdoor`。
- **封死 45° 薄玻璃对角漏缝**：`*_glass_pane` / `iron_bars` 45° 对角步进会报 `UNSEALED_PANE_DIAGONAL_GAP`；转角立角柱、换整块玻璃，或仅沿正交平墙铺设。
- **真内透与室内动线**：窗后露真实楼板与灯具，禁整片砌发光块假内透；疾跑跳上楼梯需 **≥2.5–3 格**头顶净空；门洞净高 ≥2 格。
- **地下/水下墙体**：用 `render_view(hideFluids=true)` 和 `inspect_space(mode="elevation", skipNatural=true)` 区分露空墙与埋土/防水外壳，绝不凿穿防水壳或往泥土里开假窗；斜撑/拱肋须 **6 邻接面贴面**。
