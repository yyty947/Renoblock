import crypto from "node:crypto";
import {
  coordsFromIndex,
  PermissionCode,
  posKey,
  voxelIndex,
  VoxelPresence,
  type BaseAnalysisSnapshot,
  type BlockStateSpec,
  type Bounds3,
  type BuildProfile,
  type CanonicalVoxelIR,
  type CardinalDir,
  type DefectFingerprint,
  type DesensitizedEntityMeta,
  type DimensionId,
  type PalettePolicy,
  type PermissionCodeValue,
  type ProjectVersionPair,
  type RawNbtSidecar,
  type SiteIdentityDigest,
  type SpatialIntentPin,
  type Vec3,
  type ZoneIntentRule,
} from "@renoblock/contracts";
import {
  getBlockPhysics,
  loadMc12111Snapshot,
  loadVersionSnapshotOrFallbackReadOnly,
  type McVersionSnapshot,
} from "@renoblock/io";
import { extractHardFactSkeleton } from "./skeleton.js";

const DIRS6: readonly [number, number, number][] = [
  [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
];

const HORIZ4: readonly [number, number][] = [[1, 0], [-1, 0], [0, 1], [0, -1]];

const DIR_VEC: Readonly<Record<CardinalDir, readonly [number, number, number]>> = {
  north: [0, 0, -1],
  south: [0, 0, 1],
  east: [1, 0, 0],
  west: [-1, 0, 0],
  up: [0, 1, 0],
  down: [0, -1, 0],
};

export function isRedstoneComponent(blockId: string): boolean {
  if (!blockId.startsWith("minecraft:")) return false;
  return (
    blockId === "minecraft:redstone_wire" ||
    blockId === "minecraft:repeater" ||
    blockId === "minecraft:comparator" ||
    blockId === "minecraft:redstone_torch" ||
    blockId === "minecraft:redstone_wall_torch" ||
    blockId === "minecraft:observer" ||
    blockId === "minecraft:piston" ||
    blockId === "minecraft:sticky_piston" ||
    blockId === "minecraft:piston_head" ||
    blockId === "minecraft:moving_piston" ||
    blockId === "minecraft:hopper" ||
    blockId === "minecraft:dispenser" ||
    blockId === "minecraft:dropper" ||
    blockId === "minecraft:crafter" ||
    blockId === "minecraft:redstone_lamp" ||
    blockId === "minecraft:redstone_block" ||
    blockId === "minecraft:target" ||
    blockId === "minecraft:note_block" ||
    blockId === "minecraft:tnt" ||
    blockId === "minecraft:daylight_detector" ||
    blockId === "minecraft:tripwire_hook" ||
    blockId === "minecraft:tripwire" ||
    blockId === "minecraft:lever" ||
    blockId === "minecraft:jukebox" ||
    blockId === "minecraft:lectern" ||
    blockId.includes("copper_bulb") ||
    blockId.includes("sculk_sensor") ||
    blockId === "minecraft:powered_rail" ||
    blockId === "minecraft:detector_rail" ||
    blockId === "minecraft:activator_rail" ||
    blockId.endsWith("_button") ||
    blockId.endsWith("_pressure_plate")
  );
}

export function isOrdinaryRail(blockId: string): boolean {
  return blockId === "minecraft:rail";
}

export function isActiveRailBlockId(blockId: string): boolean {
  return (
    blockId === "minecraft:powered_rail" ||
    blockId === "minecraft:detector_rail" ||
    blockId === "minecraft:activator_rail"
  );
}

export function isAnyRailBlockId(blockId: string): boolean {
  return isOrdinaryRail(blockId) || isActiveRailBlockId(blockId);
}

/**
 * Exact MC Java rail connection port offsets `(dx, dy, dz)` by rail `shape` (Wave 4A A5).
 * Two adjacent rails connect ONLY when their exit ports mutually align (parallel straight tracks never merge!).
 */
export function getRailPortOffsets(shape: string | undefined): readonly (readonly [number, number, number])[] {
  switch (shape ?? "north_south") {
    case "north_south":
      return [[0, 0, -1], [0, -1, -1], [0, 0, 1], [0, -1, 1]];
    case "east_west":
      return [[1, 0, 0], [1, -1, 0], [-1, 0, 0], [-1, -1, 0]];
    case "ascending_north":
      return [[0, 1, -1], [0, 0, 1], [0, -1, 1]];
    case "ascending_south":
      return [[0, 1, 1], [0, 0, -1], [0, -1, -1]];
    case "ascending_east":
      return [[1, 1, 0], [-1, 0, 0], [-1, -1, 0]];
    case "ascending_west":
      return [[-1, 1, 0], [1, 0, 0], [1, -1, 0]];
    case "south_east":
      return [[0, 0, 1], [0, -1, 1], [1, 0, 0], [1, -1, 0]];
    case "south_west":
      return [[0, 0, 1], [0, -1, 1], [-1, 0, 0], [-1, -1, 0]];
    case "north_west":
      return [[0, 0, -1], [0, -1, -1], [-1, 0, 0], [-1, -1, 0]];
    case "north_east":
      return [[0, 0, -1], [0, -1, -1], [1, 0, 0], [1, -1, 0]];
    default:
      return [[0, 0, -1], [0, -1, -1], [0, 0, 1], [0, -1, 1]];
  }
}

export function areRailsPortConnected(
  ax: number,
  ay: number,
  az: number,
  aSpec: BlockStateSpec,
  bx: number,
  by: number,
  bz: number,
  bSpec: BlockStateSpec,
): boolean {
  const dx = bx - ax;
  const dy = by - ay;
  const dz = bz - az;
  const aPorts = getRailPortOffsets(aSpec.properties.shape);
  let aHas = false;
  for (const [px, py, pz] of aPorts) {
    if (px === dx && py === dy && pz === dz) {
      aHas = true;
      break;
    }
  }
  if (!aHas) return false;
  const bPorts = getRailPortOffsets(bSpec.properties.shape);
  for (const [px, py, pz] of bPorts) {
    if (px === -dx && py === -dy && pz === -dz) return true;
  }
  return false;
}

const RAIL_SLOPE_BACKING_DIR: Readonly<Record<string, readonly [number, number]>> = {
  ascending_north: [0, -1],
  ascending_south: [0, 1],
  ascending_east: [1, 0],
  ascending_west: [-1, 0],
};

export interface HumanRuleLabel {
  readonly humanLabel: string;
  readonly humanHint?: string;
}

/**
 * Plain-Chinese player-facing labels and concise hints for lock reasons, audit ruleIds,
 * and indirect risk branch kinds (Wave 4A D3).
 */
export function getHumanLabelForRule(codeOrReason: string): HumanRuleLabel {
  const raw = (codeOrReason ?? "").trim();
  if (!raw) return { humanLabel: "规则提示" };

  // 1. Exact audit ruleIds & indirect branch kinds
  const EXACT: Readonly<Record<string, HumanRuleLabel>> = {
    // Audit rules
    FLOATING_26ADJ: { humanLabel: "方块悬空未连接支撑", humanHint: "请把它接到地面或主结构上，避免在世界里凭空漂浮。" },
    GRAVITY_NO_SUPPORT: { humanLabel: "重力方块正下方悬空", humanHint: "沙子、砂砾、混凝土粉末或铁砧正下方必须有支撑块，否则加载后会掉落。" },
    CREATIVE_ONLY_BLOCK: { humanLabel: "生存模式无法获取的方块", humanHint: "请换回生存可合成或可采集的常规方块。" },
    SURVIVAL_UNBREAKABLE_DEMOLITION: { humanLabel: "生存模式无法拆除或替换基岩", humanHint: "请保留原有基岩不动，或改在上方/周围施工。" },
    UNPERSISTENT_LEAF: { humanLabel: "新放树叶未设常驻属性", humanHint: "装饰树叶需要设置 persistent=true，否则生存里会自动枯萎消失。" },
    UNWAXED_COPPER: { humanLabel: "铜块未涂蜡会氧化变色", humanHint: "若想保持当前色泽，请改用涂蜡铜（waxed_*）变体。" },
    CHEST_LID_BLOCKED: { humanLabel: "箱子上方被挡住打不开", humanHint: "请保留箱顶留空，或换成玻璃、半砖、楼梯等不挡盖的方块。" },
    HANGING_NO_SUPPORT: { humanLabel: "挂画或展示框缺少背墙", humanHint: "请恢复挂画/展示框背后的实体支撑墙，避免实体掉落。" },
    HANGING_OCCLUDED: { humanLabel: "挂画或展示框被实块遮挡", humanHint: "请清理实体正面所占空间，避免实体被挤掉。" },
    ENTITY_SURFACE_OVERLAP: { humanLabel: "新方块与挂画/展示框重叠", humanHint: "请避开挂画或展示框占用的正面格位。" },
    UNSUPPORTED_ATTACHMENT: { humanLabel: "附着方块缺少支撑面", humanHint: "火把、灯笼、告示牌、旗帜、地毯、链条或按钮需要依附在有效支撑面上。" },
    SPAWN_DARK_SPOT: { humanLabel: "地面偏暗可能刷怪", humanHint: "建议在周边补充照明，使地面亮度达到 1 以上。" },
    NEW_INDOOR_DARK_SPOTS: { humanLabel: "改灯后室内出现新暗区", humanHint: "拆除或替换光源后室内出现了新的可刷怪暗格，建议就近补灯。" },
    BLOCKED_CORE_ROUTE: { humanLabel: "原来的通路可能断了", humanHint: "从入口暂时走不到原有储物或功能区，请核对门洞与楼梯通行。" },
    DOOR_REMOVED_OR_BROKEN: { humanLabel: "原有门被移除或只剩半扇", humanHint: "请保留完整的上下两格门，或在原开口 2 格内完整迁移新门。" },
    DOOR_HEADROOM_BLOCKED: { humanLabel: "门前通行高度不足两格", humanHint: "请保持门前后至少两格净空，不要在头部位置放置阻挡物。" },
    DOOR_STATE_MISMATCH: { humanLabel: "门上下两格开关状态不一致", humanHint: "请确保门的下半格与上半格 open/powered 状态完全一致。" },
    UNSEALED_PANE_DIAGONAL_GAP: { humanLabel: "玻璃板斜角存在未封口缝隙", humanHint: "玻璃板或铁栏杆不能 45° 斜连，请加转角柱或改用整块玻璃。" },
    UNSKINNED_EXTERIOR_PATCH: { humanLabel: "外墙局部疑似漏换材", humanHint: "这一格被新材质包围但未改动，请确认是否遗漏。" },
    OUTWARD_EXPANSION_OVERLAP_HINT: { humanLabel: "水平外扩较多，请留意邻地空间", humanHint: "放回生存存档时请先确认外扩一侧不会撞到旁边的建筑。" },
    LAVA_FIRE_HAZARD: { humanLabel: "熔岩或明火附近有引燃风险", humanHint: "可燃木质/羊毛方块暴露在岩浆或火焰引燃范围内，建议用不可燃材料隔开。" },
    VILLAGER_STALL_BREACH: { humanLabel: "村民交易隔间防护被破坏", humanHint: "请保留村民头顶、围栏挡板与交易窗口，防止窒息或逃跑。" },
    USER_BANNED_BLOCK: { humanLabel: "使用了玩家禁用的方块", humanHint: "请替换为当前允许清单中的材料。" },
    UNVERIFIED_UNSET_COVERAGE: { humanLabel: "触及未加载或未知边界区域", humanHint: "该位置周边数据未完整读取，无法确认安全性，请勿修改未知格。" },
    ROOM_PARTITION_BYPASSED: { humanLabel: "房间隔墙被绕通或打穿", humanHint: "原本独立的两个室内房间在没有门的情况下连通了，请把隔墙延伸封严或加门。" },
    PARTITION_ABUTS_CONTINUOUS_GLASS: { humanLabel: "室内隔墙直接顶在连续玻璃面上", humanHint: "建议在隔墙与玻璃交界处加一根实体立柱收口，避免观感穿帮。" },
    ENCHANTING_AIR_GAP_BLOCKED: { humanLabel: "附魔台与书架之间的空气隔层被堵住", humanHint: "附魔台与书架之间必须保持 1 格完全为空，否则会降低附魔等级。" },
    CONTAINER_SEALED_OFF: { humanLabel: "容器或工作台所有交互面都被封死", humanHint: "请至少保留一个可点击的开口方向，确保玩家仍能正常使用。" },
    REDSTONE_POWER_ENV_CHANGED: { humanLabel: "机关附近供电环境发生变化", humanHint: "新增或移除了红石电源块，可能影响相邻漏斗或红石装置动作，建议确认。" },
    RAIL_CLEARANCE_BLOCKED: { humanLabel: "铁轨正上方通行净空被挡住", humanHint: "请保持已保护铁轨正上方留空，避免矿车卡头或撞停。" },
    RAIL_CONTINUITY_BROKEN: { humanLabel: "连续铁路线路被截断", humanHint: "请恢复被拆除的铁轨段，确保铁路线路连续贯通。" },
    WATERWAY_CLEARANCE_BLOCKED: { humanLabel: "冰道或气泡柱出口被堵住", humanHint: "请保留冰道上方两格净空及气泡柱顶部的通畅出口。" },
    // Indirect risk branches
    signal_chain_suspect: { humanLabel: "可能波及红石或侦测器信号链", humanHint: "邻格连着红石或墙体传信结构，已暂停自动连边更新以防误触机关。" },
    locked_neighbor: { humanLabel: "紧邻受保护方块，已暂停自动连边", humanHint: "相邻受保护方块的外观连边未强行改写，请确认是否影响原结构。" },
    boundary_truncated: { humanLabel: "线路延伸到选区边界外，未查到头", humanHint: "墙柱或线路贴着选区边缘被截断，边界外可能有未见的侦测器或机关。" },
    non_convergent: { humanLabel: "连锁更新超过安全高度上限", humanHint: "垂直墙柱过长已暂停自动级联，请检查是否有超高传信墙。" },
    unknown_neighbor: { humanLabel: "紧邻未加载区域，已暂停连边推断", humanHint: "邻格数据未知，不能假定为空气，请勿在未加载边界处强行改连边。" },
    // Exact lock reasons
    chest_lid_clearance: { humanLabel: "箱盖上方要留空", humanHint: "这里控制开箱空间，可保留空气或换用玻璃、楼梯、单层半砖等不挡盖材料。" },
    shulker_open_clearance: { humanLabel: "潜影盒开口方向需留空", humanHint: "潜影盒打开时会向外伸展，开口前方这一格请保持为空。" },
    farmland_headroom: { humanLabel: "耕地正上方仅限种植作物", humanHint: "这里可为空或补种小麦、胡萝卜等匹配作物，避免压坏耕地。" },
    farmland_crop: { humanLabel: "受保护的耕地与农作物", humanHint: "原有耕地与已种作物受保护，避免误毁农田。" },
    enchanting_bookshelf: { humanLabel: "附魔台有效书架受保护", humanHint: "保留书架以维持原有附魔等级。" },
    enchanting_air_gap: { humanLabel: "附魔台与书架间必须留空", humanHint: "保持这 1 格空气畅通，避免遮挡书架符文传导。" },
    active_rail_network: { humanLabel: "运行中的铁路线路受保护", humanHint: "该铁轨与动力轨、红石或矿车相连，受保护不可随意改动。" },
    survival_unbreakable_bedrock: { humanLabel: "生存模式不可破坏的基岩受保护", humanHint: "生存模式下无法挖除或替换原有基岩，请保留不动。" },
    rail_slope_backing: { humanLabel: "斜坡铁轨的靠背支撑块", humanHint: "仅允许等形实体实心块原位换材，不可挖空。" },
    fluid_retaining_wall: { humanLabel: "挡水/挡岩浆侧壁", humanHint: "仅允许等形且保持挡水与含水状态一致的换材，不可挖漏。" },
    fluid_floor: { humanLabel: "水体或岩浆底部承托层", humanHint: "仅允许等形且保持防漏的换材，不可挖空。" },
    fluid_wooden_door: { humanLabel: "挡水木门受保护", humanHint: "仅允许保持同朝向与同开关状态的木门原位换材。" },
    ice_boatway_surface: { humanLabel: "冰船高速通道冰面", humanHint: "请保留冰道表面与上方两格通行净空。" },
    wall_signal_column: { humanLabel: "疑似垂直石墙传信机关", humanHint: "高柱石墙紧邻机关，禁止改动以免打断传信。" },
    wall_signal_neighbor: { humanLabel: "垂直传信墙旁侧格（只读）", humanHint: "改动此处会改变旁边石墙的贴合形态并触发信号。" },
    wall_signal_trigger: { humanLabel: "垂直传信墙触发器", humanHint: "受保护的机关触发部件。" },
    wall_signal_cap: { humanLabel: "垂直传信墙顶部格（只读）", humanHint: "改动此处会影响下方整列石墙形态。" },
    observer_watched_face: { humanLabel: "侦测器正对监控的方块", humanHint: "改动此格会立刻触发侦测器输出红石脉冲。" },
    observer_output_face: { humanLabel: "侦测器红石输出端", humanHint: "受保护的侦测器信号输出位置。" },
    qc_zone: { humanLabel: "活塞/发射器准连接感应区", humanHint: "实体实心块可原位换材，空气格保持不动以免误触发机械。" },
    qc_neighbor: { humanLabel: "机械紧邻保护格", humanHint: "实体实心块可原位换材，勿随意增删。" },
    qc_upper_buffer: { humanLabel: "机械上方感应缓冲格", humanHint: "实体实心块可原位换材，保持原导电与空间关系。" },
    qc_stair_reskin: { humanLabel: "机械邻近楼梯（仅可同态换材）", humanHint: "请保持楼梯朝向、上下半、拐角与含水属性完全一致。" },
    piston_extension_clearance: { humanLabel: "活塞推杆伸展净空", humanHint: "保持为空，防止卡住活塞伸缩。" },
    piston_immovable_stop: { humanLabel: "活塞不可推动止挡块", humanHint: "起限位止挡作用，不可替换为可推动方块。" },
    piston_push_chain_movable: { humanLabel: "活塞推链中的可推动实心块", humanHint: "仅允许替换为同样可推动的普通实体实心块。" },
    piston_push_chain_stair: { humanLabel: "活塞推链中的楼梯（仅可同态换材）", humanHint: "请保持楼梯朝向与形状完全一致。" },
    piston_push_chain: { humanLabel: "活塞推链受保护方块", humanHint: "参与活塞推动，禁止随意改动。" },
    decorative_piston_creative: { humanLabel: "疑似装饰性未伸出活塞（创造模式）", humanHint: "周围无红石电源，已免除大范围连坐锁；如需替换或删除，请由玩家在区域规则里开启装饰红石解锁。" },
    player_unlocked_decorative_redstone: { humanLabel: "玩家已允许编辑的装饰性红石区", humanHint: "已按玩家明确设置解锁此区域内的装饰红石与活塞。" },
    redstone_support_floor: { humanLabel: "红石元件下方的承托地板", humanHint: "仅允许换为同样导电的实体实心块，不可挖空或改半砖。" },
    redstone_conductive_neighbor: { humanLabel: "红石元件旁的导电传导块", humanHint: "仅允许换为同样导电的实体实心块，保持电路不变。" },
    redstone_wall_anchor: { humanLabel: "墙挂红石元件的背墙支撑", humanHint: "仅允许换为同样导电的实体实心块，避免元件脱落。" },
    redstone_ceiling_anchor: { humanLabel: "顶挂红石元件的天花板支撑", humanHint: "仅允许换为同样导电的实体实心块，避免元件脱落。" },
    climbing_wire_cutoff_air: { humanLabel: "红石爬线斜向防截断保护格", humanHint: "空气格不可填堵；已有实心块可原位换实心块。" },
    comparator_input_block: { humanLabel: "比较器信号读取输入格", humanHint: "受保护的比较器信号源位置。" },
    comparator_behind_wall_source: { humanLabel: "比较器隔墙读取的容器/源格", humanHint: "受保护的比较器隔墙输入源。" },
    noteblock_instrument_base: { humanLabel: "音符盒底部的音色方块", humanHint: "改动下方材质会改变音符盒音色。" },
    noteblock_top_air: { humanLabel: "音符盒上方发声留空", humanHint: "上方必须留空，否则音符盒无法发声。" },
    sculk_wool_occlusion: { humanLabel: "幽匿感测体隔音羊毛", humanHint: "羊毛用于遮蔽振动信号，请勿随意更换为其他方块。" },
    slime_anti_stick_stop: { humanLabel: "粘液块防粘连止挡块", humanHint: "防止粘液块带走旁边结构，不可换成可粘连方块。" },
    slime_adjacent_buffer: { humanLabel: "粘液/蜂蜜块相邻缓冲格", humanHint: "保持原有空间关系，避免粘连拉扯。" },
    active_command_block: { humanLabel: "正在使用的命令方块", humanHint: "含指令或连着红石，受保护不可改动。" },
    nether_portal_frame: { humanLabel: "下界传送门黑曜石框架", humanHint: "拆除框架会熄灭传送门。" },
    wall_sign_support: { humanLabel: "墙挂告示牌背墙支撑", humanHint: "仅允许实体实心块原位换材，不可挖空。" },
    standing_sign_support: { humanLabel: "立式告示牌地面支撑", humanHint: "仅允许实体实心块原位换材，不可挖空。" },
    water_stop_fixture: { humanLabel: "水流阻挡件（告示牌/按钮/栅栏门）", humanHint: "用于挡住水流或水电梯，受保护不可删除。" },
    painting_occupied_air: { humanLabel: "挂画占用空间", humanHint: "保持为空，避免挤掉挂画。" },
    painting_support_wall: { humanLabel: "挂画背后支撑墙", humanHint: "仅允许实体实心块或整块玻璃原位换材。" },
    item_frame_support_wall: { humanLabel: "展示框背后支撑墙", humanHint: "仅允许实体实心块或整块玻璃原位换材。" },
    armor_stand_upper: { humanLabel: "盔甲架占用空间", humanHint: "保持为空，避免遮挡盔甲架。" },
    armor_stand_floor: { humanLabel: "盔甲架脚下承托格", humanHint: "仅允许同碰撞形态的实心块或围栏原位换材。" },
    mod_buffer: { humanLabel: "模组方块邻格缓冲保护", humanHint: "紧邻非原版模组方块，保守保护。" },
    unknown_coverage_unset: { humanLabel: "未加载或未采样区域（只读）", humanHint: "该格内容未知，不可修改。" },
    custom_intentional_state: { humanLabel: "含水或常驻树叶等特殊状态方块", humanHint: "改写时请保留原有含水或常驻属性。" },
  };

  if (EXACT[raw]) return EXACT[raw]!;

  // 2. Prefix-based dynamic reasons
  if (raw.startsWith("fluid:")) {
    return { humanLabel: "水体/岩浆或含水方块", humanHint: "原生水与岩浆受保护；含水装饰块可保持同形态、同含水状态原位换材。" };
  }
  if (raw.startsWith("redstone:")) {
    return { humanLabel: "受保护的红石机关方块", humanHint: "保留原有电路元件，不破坏机械功能。" };
  }
  if (raw.startsWith("functional:") || raw.startsWith("block_entity:")) {
    return { humanLabel: "受保护的容器或功能设施", humanHint: "箱子、熔炉、床、告示牌或带数据的方块受保护，确保物品与玩法无损。" };
  }
  if (raw.startsWith("entity:")) {
    return { humanLabel: "实体占用空间受保护", humanHint: "避免挤压或破坏原有画作、展示框、盔甲架或生物。" };
  }
  if (raw.startsWith("mob_upper:")) {
    return { humanLabel: "生物头部活动空间", humanHint: "保持留空，防止生物窒息。" };
  }
  if (raw.startsWith("mob_floor:")) {
    return { humanLabel: "生物站立承托地面", humanHint: "仅允许同碰撞形态的原位换材，不可挖空。" };
  }
  if (raw.startsWith("mob_buffer:")) {
    return { humanLabel: "生物围栏防护边界", humanHint: "仅允许同形态围栏、墙或实心块原位换材，防止逃逸。" };
  }
  if (raw.startsWith("villager_stall_y1:") || raw.startsWith("villager_stall_ceiling:")) {
    return { humanLabel: "村民交易隔间防逃挡板", humanHint: "仅允许同形态活板门、半砖、玻璃或实体块原位换材。" };
  }
  if (raw.startsWith("sticky_block:")) {
    return { humanLabel: "粘液块或蜂蜜块机械核心", humanHint: "参与红石机械拖动，受保护不可改动。" };
  }
  if (raw.startsWith("active_special_block:") || raw.startsWith("protected_special_block:")) {
    return { humanLabel: "受保护的地图技术方块", humanHint: "屏障、光源方块、结构方块或命令方块受保护。" };
  }
  if (raw.startsWith("mod_block:")) {
    return { humanLabel: "非原版模组方块受保护", humanHint: "保留模组方块及 NBT 不受改动。" };
  }
  if (raw.startsWith("zone_locked:") || raw.startsWith("landmark_locked:")) {
    return { humanLabel: "玩家锁定的保护区域", humanHint: "此范围由玩家明确设为禁止改动。" };
  }
  if (raw.startsWith("inherited_base_connection_mismatch")) {
    return { humanLabel: "原稿原有连边偏差（已保守跳过）", humanHint: "原建筑该受保护格本来就未自动连边，本次未强行改写。" };
  }

  return { humanLabel: `规则保护提示（${raw}）` };
}

export type AttachmentSupportCheck =
  | { readonly kind: "wall_back"; readonly dx: number; readonly dz: number }
  | { readonly kind: "wall_side_any"; readonly dirs: readonly (readonly [number, number])[] }
  | { readonly kind: "ceiling"; readonly strictDownOnly?: boolean }
  | { readonly kind: "floor_sturdy" }
  | { readonly kind: "floor_solid" }
  | { readonly kind: "floor_center" }
  | { readonly kind: "floor_any_non_fluid" }
  | { readonly kind: "chain"; readonly axis: "x" | "y" | "z" };

/**
 * Unified attachment-face support requirement table shared by `placeAttached` (`script-ctx.ts`),
 * `auditSurvival` (`audit.ts`), and `trialRevertGroup` (Wave 4A B3).
 */
export function getAttachmentSupportRequirement(spec: BlockStateSpec): AttachmentSupportCheck | null {
  const id = spec.blockId;
  const p = spec.properties;
  const facingOffset = (f: string | undefined): readonly [number, number] | null => {
    if (f === "east") return [-1, 0];
    if (f === "west") return [1, 0];
    if (f === "south") return [0, -1];
    if (f === "north") return [0, 1];
    return null;
  };

  if (id.includes("_wall_hanging_sign")) {
    const f = p.facing ?? "north";
    return {
      kind: "wall_side_any",
      dirs: f === "north" || f === "south" ? [[1, 0], [-1, 0]] : [[0, 1], [0, -1]],
    };
  }
  if (
    id === "minecraft:wall_torch" ||
    id === "minecraft:soul_wall_torch" ||
    id === "minecraft:redstone_wall_torch" ||
    id.endsWith("_wall_sign") ||
    id.endsWith("_wall_banner") ||
    id === "minecraft:tripwire_hook"
  ) {
    const off = facingOffset(p.facing ?? "north")!;
    return { kind: "wall_back", dx: off[0], dz: off[1] };
  }
  if (id.endsWith("_hanging_sign")) {
    return { kind: "ceiling" };
  }
  if (id.endsWith("_sign") || id.endsWith("_banner")) {
    return { kind: "floor_solid" };
  }
  if (id === "minecraft:lever" || id.endsWith("_button")) {
    const face = p.face ?? "wall";
    if (face === "ceiling") return { kind: "ceiling", strictDownOnly: true };
    if (face === "floor") return { kind: "floor_sturdy" };
    const off = facingOffset(p.facing ?? "north")!;
    return { kind: "wall_back", dx: off[0], dz: off[1] };
  }
  if (id === "minecraft:lantern" || id === "minecraft:soul_lantern") {
    return p.hanging === "true" ? { kind: "ceiling" } : { kind: "floor_center" };
  }
  if (id === "minecraft:torch" || id === "minecraft:soul_torch" || id === "minecraft:redstone_torch") {
    return { kind: "floor_center" };
  }
  if (id.endsWith("_carpet")) {
    return { kind: "floor_any_non_fluid" };
  }
  if (id.endsWith("_pressure_plate")) {
    return { kind: "floor_center" };
  }
  if (id === "minecraft:chain" || id === "minecraft:iron_chain") {
    const axis = p.axis === "x" || p.axis === "z" ? p.axis : "y";
    return { kind: "chain", axis };
  }
  return null;
}

export function isProtectedFunctionalBlock(blockId: string): boolean {
  return (
    blockId === "minecraft:chest" ||
    blockId === "minecraft:trapped_chest" ||
    blockId === "minecraft:ender_chest" ||
    blockId === "minecraft:barrel" ||
    blockId === "minecraft:furnace" ||
    blockId === "minecraft:blast_furnace" ||
    blockId === "minecraft:smoker" ||
    blockId === "minecraft:enchanting_table" ||
    blockId === "minecraft:brewing_stand" ||
    blockId === "minecraft:anvil" ||
    blockId === "minecraft:chipped_anvil" ||
    blockId === "minecraft:damaged_anvil" ||
    blockId === "minecraft:beacon" ||
    blockId === "minecraft:respawn_anchor" ||
    blockId === "minecraft:lodestone" ||
    blockId === "minecraft:nether_portal" ||
    blockId === "minecraft:end_portal" ||
    blockId === "minecraft:end_portal_frame" ||
    blockId.endsWith("_bed") ||
    blockId.endsWith("shulker_box") ||
    blockId.endsWith("_sign")
  );
}

function isCropBlock(blockId: string): boolean {
  return (
    blockId === "minecraft:wheat" ||
    blockId === "minecraft:carrots" ||
    blockId === "minecraft:potatoes" ||
    blockId === "minecraft:beetroots" ||
    blockId === "minecraft:nether_wart" ||
    blockId === "minecraft:melon_stem" ||
    blockId === "minecraft:pumpkin_stem" ||
    blockId === "minecraft:attached_melon_stem" ||
    blockId === "minecraft:attached_pumpkin_stem" ||
    blockId === "minecraft:torchflower_crop" ||
    blockId === "minecraft:pitcher_crop" ||
    blockId === "minecraft:sweet_berry_bush"
  );
}

function isAntiStickBlock(blockId: string): boolean {
  return (
    blockId === "minecraft:obsidian" ||
    blockId === "minecraft:crying_obsidian" ||
    blockId === "minecraft:bedrock" ||
    blockId === "minecraft:reinforced_deepslate" ||
    blockId.endsWith("_glazed_terracotta") ||
    isProtectedFunctionalBlock(blockId)
  );
}

function isGravityOrHazardBlock(blockId: string): boolean {
  return (
    blockId === "minecraft:sand" ||
    blockId === "minecraft:red_sand" ||
    blockId === "minecraft:gravel" ||
    blockId.endsWith("_concrete_powder") ||
    blockId === "minecraft:soul_sand" ||
    blockId === "minecraft:magma_block" ||
    blockId === "minecraft:tnt" ||
    blockId === "minecraft:slime_block" ||
    blockId === "minecraft:honey_block" ||
    blockId === "minecraft:ice" ||
    blockId === "minecraft:packed_ice" ||
    blockId === "minecraft:blue_ice" ||
    blockId === "minecraft:frosted_ice" ||
    blockId === "minecraft:powder_snow" ||
    blockId === "minecraft:sponge" ||
    blockId === "minecraft:wet_sponge" ||
    blockId === "minecraft:farmland" ||
    blockId === "minecraft:dirt_path" ||
    blockId.includes("sculk")
  );
}

const NON_MOVABLE_OR_DESTROY_ON_PUSH = new Set<string>([
  "minecraft:pumpkin",
  "minecraft:carved_pumpkin",
  "minecraft:jack_o_lantern",
  "minecraft:melon",
  "minecraft:spawner",
  "minecraft:budding_amethyst",
  "minecraft:barrier",
  "minecraft:light",
  "minecraft:structure_block",
  "minecraft:command_block",
  "minecraft:chain_command_block",
  "minecraft:repeating_command_block",
  "minecraft:jigsaw",
  "minecraft:end_portal_frame",
  "minecraft:trial_spawner",
  "minecraft:vault",
  "minecraft:reinforced_deepslate",
  "minecraft:obsidian",
  "minecraft:crying_obsidian",
  "minecraft:bedrock",
  "minecraft:lodestone",
  "minecraft:respawn_anchor",
  "minecraft:beehive",
  "minecraft:bee_nest",
  "minecraft:crafter",
  "minecraft:heavy_core",
]);

export const PROTECTED_SPECIAL_BLOCK_IDS: ReadonlySet<string> = new Set<string>([
  "minecraft:command_block",
  "minecraft:chain_command_block",
  "minecraft:repeating_command_block",
  "minecraft:structure_block",
  "minecraft:jigsaw",
  "minecraft:barrier",
  "minecraft:light",
]);

/**
 * Blocks that cannot be legitimately mined/demolished by a survival player (`P0-10` / `D-34`).
 * Kept separate from creative-only *placement* rules so survival demolition is always blocked
 * even when custom palette filters are toggled off, while creative builds remain free to edit
 * bedrock when explicitly authorized.
 */
export const SURVIVAL_UNBREAKABLE_BLOCK_IDS: ReadonlySet<string> = new Set<string>([
  "minecraft:bedrock",
  "minecraft:barrier",
  "minecraft:light",
  "minecraft:command_block",
  "minecraft:chain_command_block",
  "minecraft:repeating_command_block",
  "minecraft:structure_block",
  "minecraft:jigsaw",
  "minecraft:end_portal_frame",
  "minecraft:reinforced_deepslate",
]);

export function isProtectedSpecialBlock(blockId: string): boolean {
  return PROTECTED_SPECIAL_BLOCK_IDS.has(blockId);
}

export function isSurvivalUnbreakableBlock(blockId: string): boolean {
  return SURVIVAL_UNBREAKABLE_BLOCK_IDS.has(blockId);
}

/** Complete 1.21.11 vanilla painting variant dimensions [width, height] (all 48 variants). */
export const PAINTING_VARIANT_DIMS: Readonly<Record<string, readonly [number, number]>> = {
  kebab: [1, 1], aztec: [1, 1], alban: [1, 1], aztec2: [1, 1], bomb: [1, 1], plant: [1, 1], wasteland: [1, 1], meditative: [1, 1],
  pool: [2, 1], courbet: [2, 1], sea: [2, 1], sunset: [2, 1], creebet: [2, 1],
  wanderer: [1, 2], graham: [1, 2], prairie_ride: [1, 2],
  match: [2, 2], bust: [2, 2], stage: [2, 2], void: [2, 2], skull_and_roses: [2, 2], wither: [2, 2],
  baroque: [2, 2], humble: [2, 2], earth: [2, 2], wind: [2, 2], water: [2, 2], fire: [2, 2],
  bouquet: [3, 3], cavebird: [3, 3], cotan: [3, 3], endboss: [3, 3], fern: [3, 3], owlemons: [3, 3],
  sunflowers: [3, 3], tides: [3, 3], backyard: [3, 4], pond: [3, 4],
  fighters: [4, 2], changing: [4, 2], finding: [4, 2], lowmist: [4, 2], passage: [4, 2],
  skeleton: [4, 3], donkey_kong: [4, 3], pointer: [4, 4], pigscene: [4, 4], burning_skull: [4, 4], orb: [4, 4], unpacked: [4, 4],
};

/**
 * Returns every occupied face-air voxel for a hanging entity (`painting`, `item_frame`, `glow_item_frame`).
 * Matches MC Java painting footprint along `facing.rotateYCCW()` and `start = -floor((dim - 1) / 2)`.
 */
export function getHangingEntityFootprint(ent: {
  readonly meta: DesensitizedEntityMeta;
  readonly rawNbt: unknown;
}): Vec3[] {
  const ap = ent.meta.anchor.pos;
  const id = ent.meta.id;
  const facing = ent.meta.facing;
  if (id !== "minecraft:painting" || !facing || facing === "up" || facing === "down") {
    return [{ x: ap.x, y: ap.y, z: ap.z }];
  }

  let pw = 1;
  let ph = 1;
  const raw = ent.rawNbt && typeof ent.rawNbt === "object" ? (ent.rawNbt as Record<string, unknown>) : null;
  const rawVariant = raw?.variant ?? raw?.Motive;
  const clampPaintingDim = (n: number): number => Math.max(1, Math.min(16, Math.round(n)));
  if (typeof rawVariant === "string" && rawVariant.trim().length > 0) {
    const key = rawVariant.trim().replace(/^minecraft:/, "");
    const dims = PAINTING_VARIANT_DIMS[key];
    if (dims) {
      pw = dims[0];
      ph = dims[1];
    }
  } else if (rawVariant && typeof rawVariant === "object") {
    const rv = rawVariant as Record<string, unknown>;
    const rw = Number(rv.width);
    const rh = Number(rv.height);
    if (Number.isFinite(rw) && rw >= 1 && Number.isFinite(rh) && rh >= 1) {
      pw = clampPaintingDim(rw);
      ph = clampPaintingDim(rh);
    }
  } else if (ent.meta.boundingSize) {
    const bs = ent.meta.boundingSize;
    const horiz = facing === "north" || facing === "south" ? bs.x : bs.z;
    if (Number.isFinite(horiz) && horiz >= 1) pw = clampPaintingDim(horiz);
    if (Number.isFinite(bs.y) && bs.y >= 1) ph = clampPaintingDim(bs.y);
  }

  const ccw: readonly [number, number] =
    facing === "north" ? [-1, 0] : facing === "east" ? [0, -1] : facing === "south" ? [1, 0] : [0, 1];
  const startW = -Math.floor((pw - 1) / 2);
  const startH = -Math.floor((ph - 1) / 2);
  const cells: Vec3[] = [];
  for (let dw = 0; dw < pw; dw++) {
    for (let dh = 0; dh < ph; dh++) {
      cells.push({
        x: ap.x + ccw[0] * (startW + dw),
        y: ap.y + startH + dh,
        z: ap.z + ccw[1] * (startW + dw),
      });
    }
  }
  return cells;
}

export function isFullGlassBlock(blockId: string): boolean {
  return blockId === "minecraft:glass" || blockId.endsWith("_stained_glass");
}

export function isInertStairBlock(blockId: string): boolean {
  return blockId.startsWith("minecraft:") && blockId.endsWith("_stairs");
}

export function isWoodenDoorBlock(blockId: string): boolean {
  return (
    blockId.startsWith("minecraft:") &&
    blockId.endsWith("_door") &&
    blockId !== "minecraft:iron_door" &&
    !blockId.includes("copper_door")
  );
}

/**
 * Strict movable inert solid cube predicate for piston push chains (D-16 Phase B+):
 * Every INERT_SOLID_CONDUCTOR cube whose MC 1.21.11 piston push reaction is strictly NORMAL
 * (excludes DESTROY blocks like pumpkin/melon, BLOCK/immovable blocks, PUSH_ONLY glazed terracotta,
 * sticky/slime/honey, gravity blocks, block entities, and redstone components).
 */
export function isMovableInertSolidConductor(
  spec: { readonly blockId: string; readonly properties: Readonly<Record<string, string>>; readonly stateStr: string } | null,
  snapshot: McVersionSnapshot = loadMc12111Snapshot(),
): boolean {
  if (!spec) return false;
  if (NON_MOVABLE_OR_DESTROY_ON_PUSH.has(spec.blockId)) return false;
  return isInertSolidConductor(spec, snapshot);
}

/**
 * Strict INERT_SOLID_CONDUCTOR whitelist predicate (D-16):
 * Full 1x1x1 opaque solid conductive vanilla cube that is neither functional, redstone,
 * anti-stick, sticky, gravity-affected, nor bubble-column generator (soul_sand/magma).
 * Swapping between two INERT_SOLID_CONDUCTOR blocks is 100% electrically & structurally identical in MC 1.21.11!
 */
export function isInertSolidConductor(
  spec: { readonly blockId: string; readonly properties: Readonly<Record<string, string>>; readonly stateStr: string } | null,
  snapshot: McVersionSnapshot = loadMc12111Snapshot(),
): boolean {
  if (!spec) return false;
  const id = spec.blockId;
  if (!id.startsWith("minecraft:")) return false;
  if (
    isRedstoneComponent(id) ||
    isProtectedFunctionalBlock(id) ||
    isProtectedSpecialBlock(id) ||
    isAntiStickBlock(id) ||
    isGravityOrHazardBlock(id)
  ) {
    return false;
  }
  if (id.endsWith("_leaves") || id.endsWith("_slab") || id.endsWith("_stairs") || id.endsWith("_door") || id.endsWith("_trapdoor") || id.endsWith("_fence") || id.endsWith("_fence_gate") || id.endsWith("_wall") || id.endsWith("_pane")) {
    return false;
  }
  const phys = getBlockPhysics(snapshot, spec);
  return (
    phys.isRedstoneConductor &&
    phys.occludes &&
    phys.lightBlock === 15 &&
    phys.isFaceSturdyUp &&
    phys.isFaceSturdyDown &&
    phys.isFaceSturdySide &&
    !phys.isAir &&
    !phys.isFluid
  );
}

const FARMLAND_PLANTABLE_CROPS = new Set<string>([
  "minecraft:wheat",
  "minecraft:carrots",
  "minecraft:potatoes",
  "minecraft:beetroots",
  "minecraft:torchflower_crop",
  "minecraft:pitcher_crop",
  "minecraft:melon_stem",
  "minecraft:pumpkin_stem",
]);

const FULL_CUBE_LIGHT_BLOCKS = new Set<string>([
  "minecraft:sea_lantern",
  "minecraft:glowstone",
  "minecraft:ochre_froglight",
  "minecraft:verdant_froglight",
  "minecraft:pearlescent_froglight",
  "minecraft:shroomlight",
]);

function isDoubleSlabSpec(
  spec: { readonly blockId: string; readonly properties: Readonly<Record<string, string>> } | null,
): boolean {
  return spec !== null && spec.blockId.endsWith("_slab") && spec.properties.type === "double";
}

function isFullCubeLightBlock(
  spec: { readonly blockId: string } | null,
): boolean {
  return spec !== null && FULL_CUBE_LIGHT_BLOCKS.has(spec.blockId);
}

function isPersistentLeavesSpec(
  spec: { readonly blockId: string; readonly properties: Readonly<Record<string, string>> } | null,
): boolean {
  return spec !== null && spec.blockId.endsWith("_leaves") && spec.properties.persistent === "true";
}

function isRawFluidBlockId(id: string): boolean {
  return id === "minecraft:water" || id === "minecraft:lava" || id === "minecraft:bubble_column";
}

function isGlassLikeBlockId(id: string): boolean {
  return isFullGlassBlock(id) || id === "minecraft:tinted_glass";
}

function isNonBlockingChestLidCandidate(
  spec: { readonly blockId: string; readonly properties: Readonly<Record<string, string>>; readonly stateStr: string },
  snapshot: McVersionSnapshot,
): boolean {
  const id = spec.blockId;
  if (!id.startsWith("minecraft:")) return false;
  if (isProtectedSpecialBlock(id) || isGravityOrHazardBlock(id)) return false;
  if (isRawFluidBlockId(id)) return false;
  if (isGlassLikeBlockId(id)) return true;
  if (id.endsWith("_stairs")) return true;
  if (id.endsWith("_slab")) return (spec.properties.type ?? "bottom") !== "double";
  const phys = getBlockPhysics(snapshot, spec);
  return !phys.isRedstoneConductor && !phys.isFluid;
}

function isPistonTriggerBlock(blockId: string): boolean {
  if (!blockId.startsWith("minecraft:")) return false;
  if (blockId === "minecraft:piston" || blockId === "minecraft:sticky_piston") return false;
  return (
    blockId === "minecraft:redstone_wire" ||
    blockId === "minecraft:repeater" ||
    blockId === "minecraft:comparator" ||
    blockId === "minecraft:redstone_torch" ||
    blockId === "minecraft:redstone_wall_torch" ||
    blockId === "minecraft:observer" ||
    blockId === "minecraft:redstone_block" ||
    blockId === "minecraft:lever" ||
    blockId === "minecraft:piston_head" ||
    blockId === "minecraft:moving_piston" ||
    blockId === "minecraft:daylight_detector" ||
    blockId === "minecraft:target" ||
    blockId === "minecraft:tripwire_hook" ||
    blockId === "minecraft:tripwire" ||
    blockId === "minecraft:trapped_chest" ||
    blockId === "minecraft:lectern" ||
    blockId === "minecraft:lightning_rod" ||
    blockId === "minecraft:powered_rail" ||
    blockId === "minecraft:detector_rail" ||
    blockId === "minecraft:activator_rail" ||
    blockId === "minecraft:slime_block" ||
    blockId === "minecraft:honey_block" ||
    blockId.includes("sculk_sensor") ||
    blockId.endsWith("_button") ||
    blockId.endsWith("_pressure_plate")
  );
}

/**
 * Evaluates whether a locked cell permits a physics-/collision-equivalent in-place reskin
 * or targeted safe placement (D-16 + Wave 4A A1/A2):
 * - GREEN / CUSTOM_STATE: freely editable
 * - YELLOW `chest_lid_clearance`: permits AIR or verified non-chest-blocking blocks (glass, single slabs, stairs, non-conductors).
 * - YELLOW `farmland_headroom`: permits planting matching crops on currently empty farmland headroom.
 * - ORANGE_RESKIN: strictly in-place inert-solid <-> inert-solid (or double-slab <-> double-slab, full-glass <-> full-glass,
 *   or role-compatible full-cube lighting), NEVER clear to air!
 * - YELLOW water-containment (`fluid_retaining_wall` / `fluid_floor` / `fluid:*` non-fluid blocks): permits verified
 *   same-shape, same-`waterlogged` swaps (double slabs, waterlogged stairs/slabs, `sea_lantern`<->`glowstone`/`*_froglight`,
 *   persistent leaves <-> persistent leaves, inert solids, glass), NEVER clear to air or replace raw fluids!
 * - YELLOW (`mob_buffer` / `mob_floor` / `armor_stand_floor` / `villager_stall_*` / `piston_push_chain_stair` / `qc_stair_reskin` / `fluid_wooden_door`):
 *   strictly 1:1 collision-equivalent swap, NEVER clear to air!
 * - RED / READONLY / all other YELLOW locks: strictly immutable.
 */
export function canReskinLockedVoxel(
  perm: PermissionCodeValue,
  reason: string | undefined,
  oldSpec: { readonly blockId: string; readonly properties: Readonly<Record<string, string>>; readonly stateStr: string } | null,
  newSpec: { readonly blockId: string; readonly properties: Readonly<Record<string, string>>; readonly stateStr: string } | null,
  snapshot: McVersionSnapshot = loadMc12111Snapshot(),
): boolean {
  if (perm === PermissionCode.GREEN || perm === PermissionCode.CUSTOM_STATE) return true;
  if (perm === PermissionCode.RED || perm === PermissionCode.READONLY) return false;

  // Wave 4A A1: Targeted placement rules on empty/occupied chest lid clearance & empty farmland headroom
  if (perm === PermissionCode.YELLOW && reason === "chest_lid_clearance") {
    if (newSpec === null) return true;
    return isNonBlockingChestLidCandidate(newSpec, snapshot);
  }
  if (perm === PermissionCode.YELLOW && reason === "farmland_headroom") {
    if (oldSpec !== null) return false; // Never overwrite an existing crop or block
    if (newSpec === null) return true;
    return FARMLAND_PLANTABLE_CROPS.has(newSpec.blockId);
  }

  if (!oldSpec || !newSpec) return false;

  if (perm === PermissionCode.ORANGE_RESKIN) {
    if (reason === "decorative_piston_creative") {
      const isUnextendedPiston = (s: { readonly blockId: string; readonly properties: Readonly<Record<string, string>> }) =>
        (s.blockId === "minecraft:piston" || s.blockId === "minecraft:sticky_piston") &&
        s.properties.extended !== "true";
      return (
        isUnextendedPiston(oldSpec) &&
        isUnextendedPiston(newSpec) &&
        (oldSpec.properties.facing ?? "north") === (newSpec.properties.facing ?? "north")
      );
    }
    if (reason === "piston_push_chain_movable") {
      return isMovableInertSolidConductor(oldSpec, snapshot) && isMovableInertSolidConductor(newSpec, snapshot);
    }
    if (isInertSolidConductor(oldSpec, snapshot) && isInertSolidConductor(newSpec, snapshot)) return true;
    if (
      isDoubleSlabSpec(oldSpec) &&
      isDoubleSlabSpec(newSpec) &&
      (oldSpec.properties.waterlogged ?? "false") === (newSpec.properties.waterlogged ?? "false")
    ) {
      const oPhys = getBlockPhysics(snapshot, oldSpec);
      const nPhys = getBlockPhysics(snapshot, newSpec);
      if (oPhys.isRedstoneConductor === nPhys.isRedstoneConductor) return true;
    }
    if (isGlassLikeBlockId(oldSpec.blockId) && isGlassLikeBlockId(newSpec.blockId)) return true;
    if (isFullCubeLightBlock(oldSpec) && isFullCubeLightBlock(newSpec)) {
      if (reason === "fluid_retaining_wall" || reason === "fluid_floor") return true;
      const oPhys = getBlockPhysics(snapshot, oldSpec);
      const nPhys = getBlockPhysics(snapshot, newSpec);
      if (oPhys.isRedstoneConductor === nPhys.isRedstoneConductor) return true;
    }
    return false;
  }

  if (perm === PermissionCode.YELLOW) {
    if (reason === "piston_push_chain_stair" || reason === "qc_stair_reskin") {
      if (!isInertStairBlock(oldSpec.blockId) || !isInertStairBlock(newSpec.blockId)) return false;
      return (
        (oldSpec.properties.facing ?? "north") === (newSpec.properties.facing ?? "north") &&
        (oldSpec.properties.half ?? "bottom") === (newSpec.properties.half ?? "bottom") &&
        (oldSpec.properties.shape ?? "straight") === (newSpec.properties.shape ?? "straight") &&
        (oldSpec.properties.waterlogged ?? "false") === (newSpec.properties.waterlogged ?? "false")
      );
    }
    if (reason === "fluid_wooden_door") {
      if (!isWoodenDoorBlock(oldSpec.blockId) || !isWoodenDoorBlock(newSpec.blockId)) return false;
      return (
        (oldSpec.properties.facing ?? "north") === (newSpec.properties.facing ?? "north") &&
        (oldSpec.properties.half ?? "lower") === (newSpec.properties.half ?? "lower") &&
        (oldSpec.properties.hinge ?? "left") === (newSpec.properties.hinge ?? "left") &&
        (oldSpec.properties.open ?? "false") === (newSpec.properties.open ?? "false") &&
        (oldSpec.properties.powered ?? "false") === (newSpec.properties.powered ?? "false")
      );
    }
    // Wave 4A A2: Water-containment & waterlogged same-shape / lighting / persistent-leaves swap
    if (
      reason === "fluid_retaining_wall" ||
      reason === "fluid_floor" ||
      (reason !== undefined && reason.startsWith("fluid:"))
    ) {
      if (isRawFluidBlockId(oldSpec.blockId) || isRawFluidBlockId(newSpec.blockId)) return false;
      if ((oldSpec.properties.waterlogged ?? "false") !== (newSpec.properties.waterlogged ?? "false")) return false;
      if (isDoubleSlabSpec(oldSpec) && isDoubleSlabSpec(newSpec)) return true;
      if (
        oldSpec.blockId.endsWith("_slab") &&
        newSpec.blockId.endsWith("_slab") &&
        (oldSpec.properties.type ?? "bottom") === (newSpec.properties.type ?? "bottom")
      ) {
        return true;
      }
      if (isInertStairBlock(oldSpec.blockId) && isInertStairBlock(newSpec.blockId)) {
        return (
          (oldSpec.properties.facing ?? "north") === (newSpec.properties.facing ?? "north") &&
          (oldSpec.properties.half ?? "bottom") === (newSpec.properties.half ?? "bottom") &&
          (oldSpec.properties.shape ?? "straight") === (newSpec.properties.shape ?? "straight")
        );
      }
      if (isFullCubeLightBlock(oldSpec) && isFullCubeLightBlock(newSpec)) return true;
      if (isPersistentLeavesSpec(oldSpec) && isPersistentLeavesSpec(newSpec)) return true;
      if (isGlassLikeBlockId(oldSpec.blockId) && isGlassLikeBlockId(newSpec.blockId)) return true;
      if (isInertSolidConductor(oldSpec, snapshot) && isInertSolidConductor(newSpec, snapshot)) return true;
      if (
        oldSpec.blockId.endsWith("_trapdoor") &&
        newSpec.blockId.endsWith("_trapdoor") &&
        (oldSpec.properties.facing ?? "north") === (newSpec.properties.facing ?? "north") &&
        (oldSpec.properties.half ?? "bottom") === (newSpec.properties.half ?? "bottom") &&
        (oldSpec.properties.open ?? "false") === (newSpec.properties.open ?? "false")
      ) {
        return true;
      }
      if (
        oldSpec.blockId.endsWith("_fence") &&
        newSpec.blockId.endsWith("_fence") &&
        oldSpec.blockId.includes("nether_brick") === newSpec.blockId.includes("nether_brick")
      ) {
        return true;
      }
      if (oldSpec.blockId.endsWith("_wall") && newSpec.blockId.endsWith("_wall")) {
        return (
          (oldSpec.properties.north ?? "none") === (newSpec.properties.north ?? "none") &&
          (oldSpec.properties.south ?? "none") === (newSpec.properties.south ?? "none") &&
          (oldSpec.properties.east ?? "none") === (newSpec.properties.east ?? "none") &&
          (oldSpec.properties.west ?? "none") === (newSpec.properties.west ?? "none") &&
          (oldSpec.properties.up ?? "true") === (newSpec.properties.up ?? "true")
        );
      }
      if (oldSpec.blockId.endsWith("_pane") && newSpec.blockId.endsWith("_pane")) {
        return (
          (oldSpec.properties.north ?? "false") === (newSpec.properties.north ?? "false") &&
          (oldSpec.properties.south ?? "false") === (newSpec.properties.south ?? "false") &&
          (oldSpec.properties.east ?? "false") === (newSpec.properties.east ?? "false") &&
          (oldSpec.properties.west ?? "false") === (newSpec.properties.west ?? "false")
        );
      }
      return false;
    }
    if (reason && (reason.startsWith("villager_stall_y1:") || reason.startsWith("villager_stall_ceiling:"))) {
      const o = oldSpec.blockId;
      const n = newSpec.blockId;
      if (o.endsWith("_trapdoor") && n.endsWith("_trapdoor")) {
        return (
          (oldSpec.properties.facing ?? "north") === (newSpec.properties.facing ?? "north") &&
          (oldSpec.properties.half ?? "bottom") === (newSpec.properties.half ?? "bottom") &&
          (oldSpec.properties.open ?? "false") === (newSpec.properties.open ?? "false")
        );
      }
      if (o.endsWith("_slab") && n.endsWith("_slab")) {
        return (oldSpec.properties.type ?? "bottom") === (newSpec.properties.type ?? "bottom");
      }
      if (o.endsWith("_pane") && n.endsWith("_pane")) return true;
      if (o.endsWith("_wall") && n.endsWith("_wall")) return true;
      if (o.endsWith("_fence") && n.endsWith("_fence")) return true;
      if (isFullGlassBlock(o) && isFullGlassBlock(n)) return true;
      if (isInertSolidConductor(oldSpec, snapshot) && isInertSolidConductor(newSpec, snapshot)) return true;
      return false;
    }
    const isMobOrStandEnclosure =
      reason !== undefined &&
      (reason.startsWith("mob_buffer:") || reason.startsWith("mob_floor:") || reason === "armor_stand_floor");
    if (!isMobOrStandEnclosure) return false;
    const o = oldSpec.blockId;
    const n = newSpec.blockId;
    if (o.endsWith("_fence") && n.endsWith("_fence")) return true;
    if (o.endsWith("_fence_gate") && n.endsWith("_fence_gate")) {
      return (oldSpec.properties.open ?? "false") === (newSpec.properties.open ?? "false");
    }
    if (o.endsWith("_wall") && n.endsWith("_wall")) return true;
    if (isInertSolidConductor(oldSpec, snapshot) && isInertSolidConductor(newSpec, snapshot)) return true;
    return false;
  }

  return false;
}

export interface DecorativeSpecialBlockNotice {
  readonly count: number;
  readonly samplePositions: readonly Vec3[];
}

export interface ComputeLockOptions {
  readonly buildProfile?: BuildProfile;
  readonly zoneRules?: readonly ZoneIntentRule[];
}

export interface LockComputationResult {
  readonly permissionMask: Uint8Array;
  readonly lockReasons: ReadonlyMap<number, string>;
  readonly observerWatchedIndices: ReadonlySet<number>;
  readonly decorativeSpecialBlockNotice?: DecorativeSpecialBlockNotice;
  readonly decorativePistonNotice?: DecorativeSpecialBlockNotice;
  readonly stats: {
    readonly red: number;
    readonly yellow: number;
    readonly orangeReskin: number;
    readonly customState: number;
    readonly readonly?: number;
    readonly green: number;
  };
}

function isUnlockableDecorativeRedstoneReason(reason: string | undefined): boolean {
  if (!reason) return false;
  return (
    reason === "decorative_piston_creative" ||
    reason.startsWith("redstone:") ||
    reason.startsWith("redstone_") ||
    reason.startsWith("qc_") ||
    reason.startsWith("piston_") ||
    reason.startsWith("observer_") ||
    reason.startsWith("comparator_") ||
    reason.startsWith("noteblock_") ||
    reason.startsWith("climbing_wire") ||
    reason.startsWith("sticky_block:") ||
    reason.startsWith("slime_") ||
    reason.startsWith("sculk_") ||
    reason.startsWith("wall_signal") ||
    reason === "active_rail_network" ||
    reason === "rail_slope_backing"
  );
}

const NON_UNLOCKABLE_CONTAINER_DATA_BLOCKS: ReadonlySet<string> = new Set([
  "minecraft:hopper",
  "minecraft:dispenser",
  "minecraft:dropper",
  "minecraft:crafter",
  "minecraft:lectern",
  "minecraft:jukebox",
  "minecraft:beehive",
  "minecraft:bee_nest",
  "minecraft:chiseled_bookshelf",
  "minecraft:decorated_pot",
  "minecraft:spawner",
  "minecraft:trial_spawner",
  "minecraft:vault",
]);

/**
 * Player-only explicit override helper (Wave 4A): downgrades pure redstone/piston/QC locks inside
 * any `ZoneIntentRule` with `unlockDecorativeRedstone === true` and explicit resolved `bounds` to
 * `PermissionCode.GREEN` (`"player_unlocked_decorative_redstone"`), while strictly preserving:
 * - rules lacking explicit bounds (or unresolved `clusterId`-only rules — never silently expands to whole build!),
 * - `PermissionCode.READONLY` cells & `UNSET`/`SKIP` unknown coverage,
 * - containers/data blocks (with OR without sidecar BE: hopper/dispenser/dropper/crafter/lectern/jukebox/beehive/chiseled_bookshelf/decorated_pot/spawner/vault),
 * - `isProtectedFunctionalBlock`, `isProtectedSpecialBlock`, non-vanilla mod blocks, and entity anchors/footprints.
 */
export function applyDecorativeRedstoneUnlock(
  ir: CanonicalVoxelIR,
  lockResult: LockComputationResult,
  zoneRules: readonly ZoneIntentRule[],
  clusters?: ReadonlyArray<{ readonly clusterId: string; readonly bounds: Bounds3 }>,
): LockComputationResult {
  const unlockRules = zoneRules.filter((r) => r.unlockDecorativeRedstone === true);
  if (unlockRules.length === 0) return lockResult;

  const { size, presence, palette, paletteIndices } = ir;
  const vol = size.x * size.y * size.z;
  const mask = new Uint8Array(lockResult.permissionMask);
  const reasons = new Map<number, string>(lockResult.lockReasons);
  const observerWatched = new Set<number>(lockResult.observerWatchedIndices);

  const inBounds = (x: number, y: number, z: number): boolean =>
    x >= 0 && y >= 0 && z >= 0 && x < size.x && y < size.y && z < size.z;

  const beIndices = new Set<number>();
  for (const be of ir.sidecar.blockEntities) {
    if (inBounds(be.pos.x, be.pos.y, be.pos.z)) {
      beIndices.add(voxelIndex(be.pos.x, be.pos.y, be.pos.z, size));
    }
  }

  const entityIndices = new Set<number>();
  for (const ent of ir.sidecar.entities) {
    const ap = ent.meta.anchor.pos;
    if (inBounds(ap.x, ap.y, ap.z)) entityIndices.add(voxelIndex(ap.x, ap.y, ap.z, size));
    if (ent.meta.id === "minecraft:painting") {
      for (const fp of getHangingEntityFootprint(ent)) {
        if (inBounds(fp.x, fp.y, fp.z)) entityIndices.add(voxelIndex(fp.x, fp.y, fp.z, size));
      }
    } else if (ent.meta.id !== "minecraft:item_frame" && ent.meta.id !== "minecraft:glow_item_frame") {
      if (inBounds(ap.x, ap.y + 1, ap.z)) entityIndices.add(voxelIndex(ap.x, ap.y + 1, ap.z, size));
    }
  }

  const clusterBoundsById = new Map<string, Bounds3>();
  if (clusters) {
    for (const c of clusters) clusterBoundsById.set(c.clusterId, c.bounds);
  }

  let changed = false;
  for (const rule of unlockRules) {
    const resolvedBounds = rule.bounds ?? (rule.clusterId ? clusterBoundsById.get(rule.clusterId) : undefined);
    // Strict safety: NEVER silently expand a missing-bounds or unresolved clusterId-only rule to 0..size-1!
    if (!resolvedBounds) continue;

    const minX = Math.max(0, resolvedBounds.min.x);
    const minY = Math.max(0, resolvedBounds.min.y);
    const minZ = Math.max(0, resolvedBounds.min.z);
    const maxX = Math.min(size.x - 1, resolvedBounds.max.x);
    const maxY = Math.min(size.y - 1, resolvedBounds.max.y);
    const maxZ = Math.min(size.z - 1, resolvedBounds.max.z);
    for (let y = minY; y <= maxY; y++) {
      for (let z = minZ; z <= maxZ; z++) {
        for (let x = minX; x <= maxX; x++) {
          const idx = voxelIndex(x, y, z, size);
          if (presence[idx] === VoxelPresence.UNSET || presence[idx] === VoxelPresence.SKIP) continue;
          if (mask[idx] === PermissionCode.READONLY) continue;
          if (beIndices.has(idx) || entityIndices.has(idx)) continue;
          if (presence[idx] === VoxelPresence.BLOCK) {
            const bid = palette[paletteIndices[idx]!]!.blockId;
            if (
              !bid.startsWith("minecraft:") ||
              isProtectedFunctionalBlock(bid) ||
              isProtectedSpecialBlock(bid) ||
              NON_UNLOCKABLE_CONTAINER_DATA_BLOCKS.has(bid)
            ) {
              continue;
            }
          }
          const reason = reasons.get(idx);
          if (!isUnlockableDecorativeRedstoneReason(reason)) continue;
          mask[idx] = PermissionCode.GREEN;
          reasons.set(idx, "player_unlocked_decorative_redstone");
          observerWatched.delete(idx);
          changed = true;
        }
      }
    }
  }

  if (!changed) return lockResult;

  let red = 0, yellow = 0, orangeReskin = 0, customState = 0, readonlyCount = 0, green = 0;
  for (let i = 0; i < vol; i++) {
    const p = mask[i]!;
    if (p === PermissionCode.RED) red++;
    else if (p === PermissionCode.YELLOW) yellow++;
    else if (p === PermissionCode.ORANGE_RESKIN) orangeReskin++;
    else if (p === PermissionCode.CUSTOM_STATE) customState++;
    else if (p === PermissionCode.READONLY) readonlyCount++;
    else green++;
  }

  return {
    ...lockResult,
    permissionMask: mask,
    lockReasons: reasons,
    observerWatchedIndices: observerWatched,
    stats: { red, yellow, orangeReskin, customState, readonly: readonlyCount, green },
  };
}

const COMMAND_BLOCK_IDS: ReadonlySet<string> = new Set([
  "minecraft:command_block",
  "minecraft:chain_command_block",
  "minecraft:repeating_command_block",
]);

const STRUCT_JIGSAW_IDS: ReadonlySet<string> = new Set([
  "minecraft:structure_block",
  "minecraft:jigsaw",
]);

function unwrapNbtPrimitive(v: unknown): unknown {
  if (v && typeof v === "object" && "valueOf" in v) {
    return (v as { valueOf(): unknown }).valueOf();
  }
  return v;
}

function isNonEmptyNbtString(v: unknown): boolean {
  const prim = unwrapNbtPrimitive(v);
  return typeof prim === "string" && prim.trim().length > 0;
}

function isNbtTruthyFlag(v: unknown): boolean {
  const prim = unwrapNbtPrimitive(v);
  return prim === true || prim === 1 || prim === 1n;
}

/**
 * Computes deterministic Red / Yellow / CustomState / Green topological protection mask (D-05, D-13, D-15):
 * - RED: Redstone/mechanical core + support/attachment + conductive neighbors + QC zones + piston 12-block chains
 *   + slime/honey domains + observer watch/output + note_block base/air + containers/BEs/enchanting/farmland+crops
 *   + entity attachment walls & occupied spaces + non-minecraft:* mod blocks + ice/water-elevator stop signs
 *   + active command/structure/jigsaw blocks (and barrier/light; isolated empty ones stay RED in survival_base, GREEN+notice in creative_landmark).
 * - YELLOW: Anti-stick slime buffers + diagonal climbing-wire cutoff air + fluid-retaining walls + chest/shulker lid
 *   clearance + sculk wool buffers + 1-block mod/entity buffer.
 * - READONLY: UNSET/SKIP unknown-coverage cells (`unknown_coverage_unset`) and wall-signal neighbors.
 * - CUSTOM_STATE: Preserves intentional special states (waterlogged, persistent leaves) against updateShape clobbering.
 */
export function computeTopologicalPermissionMask(
  ir: CanonicalVoxelIR,
  snapshot: McVersionSnapshot = loadVersionSnapshotOrFallbackReadOnly(ir.dataVersion),
  options?: ComputeLockOptions,
): LockComputationResult {
  const { size, presence, palette, paletteIndices } = ir;
  const vol = size.x * size.y * size.z;
  const buildProfile: BuildProfile = options?.buildProfile ?? "survival_base";
  const mask = new Uint8Array(vol); // defaults to PermissionCode.GREEN (0)
  const reasons = new Map<number, string>();
  const observerWatchedIndices = new Set<number>();

  const inBounds = (x: number, y: number, z: number) =>
    x >= 0 && y >= 0 && z >= 0 && x < size.x && y < size.y && z < size.z;

  const isUnknownIdx = (idx: number): boolean =>
    presence[idx] === VoxelPresence.UNSET || presence[idx] === VoxelPresence.SKIP;

  const isUnknownAt = (x: number, y: number, z: number): boolean => {
    if (!inBounds(x, y, z)) return false;
    return isUnknownIdx(voxelIndex(x, y, z, size));
  };

  const isConfirmedAirAt = (x: number, y: number, z: number): boolean => {
    if (!inBounds(x, y, z)) return false;
    return presence[voxelIndex(x, y, z, size)] === VoxelPresence.AIR;
  };

  // P0-01: Mark ALL UNSET/SKIP voxels READONLY ("unknown_coverage_unset") upfront so unknown coverage is never editable
  for (let i = 0; i < vol; i++) {
    if (isUnknownIdx(i)) {
      mask[i] = PermissionCode.READONLY;
      reasons.set(i, "unknown_coverage_unset");
    }
  }

  const setPerm = (x: number, y: number, z: number, level: PermissionCodeValue, reason: string) => {
    if (!inBounds(x, y, z)) return;
    const idx = voxelIndex(x, y, z, size);
    if (isUnknownIdx(idx)) {
      // Never reclassify UNSET/SKIP unknown-coverage voxels as confirmed dry air clearances or reskinnable!
      mask[idx] = PermissionCode.READONLY;
      reasons.set(idx, "unknown_coverage_unset");
      return;
    }
    if (
      level > mask[idx]! ||
      (level === PermissionCode.ORANGE_RESKIN && mask[idx] === PermissionCode.ORANGE_RESKIN && reason === "piston_push_chain_movable")
    ) {
      mask[idx] = level;
      reasons.set(idx, reason);
    }
  };

  const blockAt = (x: number, y: number, z: number) => {
    if (!inBounds(x, y, z)) return null;
    const idx = voxelIndex(x, y, z, size);
    if (presence[idx] !== VoxelPresence.BLOCK) return null;
    return palette[paletteIndices[idx]!]!;
  };

  const setReskinOrStrict = (
    x: number,
    y: number,
    z: number,
    fallbackLevel: PermissionCodeValue,
    reason: string,
    allowGlass = false,
  ) => {
    const b = blockAt(x, y, z);
    if (b && (isInertSolidConductor(b, snapshot) || (allowGlass && isFullGlassBlock(b.blockId)))) {
      setPerm(x, y, z, PermissionCode.ORANGE_RESKIN, reason);
    } else {
      setPerm(x, y, z, fallbackLevel, reason);
    }
  };

  // Pre-index BlockEntities & smart-grade active vs isolated-empty command/structure/jigsaw blocks
  const beByIndex = new Map<number, (typeof ir.sidecar.blockEntities)[number]>();
  for (const be of ir.sidecar.blockEntities) {
    if (inBounds(be.pos.x, be.pos.y, be.pos.z)) {
      beByIndex.set(voxelIndex(be.pos.x, be.pos.y, be.pos.z, size), be);
    }
  }

  const hasAdjacentRedstone = (x: number, y: number, z: number): boolean => {
    for (const [dx, dy, dz] of DIRS6) {
      const nb = blockAt(x + dx, y + dy, z + dz);
      if (nb && isRedstoneComponent(nb.blockId)) return true;
    }
    return false;
  };

  const commandBlockIndices = new Set<number>();
  const activeCommandBlocks = new Set<number>();
  const activeStructJigsaw = new Set<number>();

  for (let i = 0; i < vol; i++) {
    if (presence[i] !== VoxelPresence.BLOCK) continue;
    const bid = palette[paletteIndices[i]!]!.blockId;
    if (COMMAND_BLOCK_IDS.has(bid)) {
      commandBlockIndices.add(i);
      const { x, y, z } = coordsFromIndex(i, size);
      const raw = beByIndex.get(i)?.rawNbt as Record<string, unknown> | undefined;
      if (
        (raw && (isNonEmptyNbtString(raw.Command) || isNbtTruthyFlag(raw.auto))) ||
        hasAdjacentRedstone(x, y, z)
      ) {
        activeCommandBlocks.add(i);
      }
    } else if (STRUCT_JIGSAW_IDS.has(bid)) {
      const { x, y, z } = coordsFromIndex(i, size);
      const raw = beByIndex.get(i)?.rawNbt as Record<string, unknown> | undefined;
      if (
        (raw &&
          (isNonEmptyNbtString(raw.name) ||
            isNonEmptyNbtString(raw.target) ||
            isNonEmptyNbtString(raw.pool))) ||
        hasAdjacentRedstone(x, y, z)
      ) {
        activeStructJigsaw.add(i);
      }
    }
  }

  // Transitive 6-adjacent active command-block chain propagation
  if (activeCommandBlocks.size > 0 && commandBlockIndices.size > activeCommandBlocks.size) {
    const cmdQueue = [...activeCommandBlocks];
    let qh = 0;
    while (qh < cmdQueue.length) {
      const cur = cmdQueue[qh++]!;
      const { x, y, z } = coordsFromIndex(cur, size);
      for (const [dx, dy, dz] of DIRS6) {
        const nx = x + dx, ny = y + dy, nz = z + dz;
        if (!inBounds(nx, ny, nz)) continue;
        const ni = voxelIndex(nx, ny, nz, size);
        if (commandBlockIndices.has(ni) && !activeCommandBlocks.has(ni)) {
          activeCommandBlocks.add(ni);
          cmdQueue.push(ni);
        }
      }
    }
  }

  // Mark active command/structure/jigsaw blocks RED with specific reasons BEFORE generic BE loop
  for (const idx of activeCommandBlocks) {
    const { x, y, z } = coordsFromIndex(idx, size);
    setPerm(x, y, z, PermissionCode.RED, "active_command_block");
  }
  for (const idx of activeStructJigsaw) {
    const { x, y, z } = coordsFromIndex(idx, size);
    const bid = palette[paletteIndices[idx]!]!.blockId;
    setPerm(x, y, z, PermissionCode.RED, `active_special_block:${bid}`);
  }

  const decorativeSpecialCandidates: number[] = [];
  const decorativePistonCandidates: number[] = [];

  const hasPistonTriggerWithinManhattan2 = (px: number, py: number, pz: number): boolean => {
    for (let dy = -2; dy <= 2; dy++) {
      const remY = 2 - Math.abs(dy);
      for (let dz = -remY; dz <= remY; dz++) {
        const remZ = remY - Math.abs(dz);
        for (let dx = -remZ; dx <= remZ; dx++) {
          if (dx === 0 && dy === 0 && dz === 0) continue;
          const nb = blockAt(px + dx, py + dy, pz + dz);
          if (nb && isPistonTriggerBlock(nb.blockId)) return true;
        }
      }
    }
    return false;
  };

  // Mark BlockEntity positions RED unconditionally EXCEPT command/structure/jigsaw blocks
  // (which are explicitly smart-graded above and in step 1b with accurate active/protected/creative reasons).
  for (const be of ir.sidecar.blockEntities) {
    if (!inBounds(be.pos.x, be.pos.y, be.pos.z)) continue;
    const bAt = blockAt(be.pos.x, be.pos.y, be.pos.z);
    if (bAt !== null && (COMMAND_BLOCK_IDS.has(bAt.blockId) || STRUCT_JIGSAW_IDS.has(bAt.blockId))) {
      continue;
    }
    setPerm(be.pos.x, be.pos.y, be.pos.z, PermissionCode.RED, `block_entity:${be.meta.id}`);
  }

  for (const ent of ir.sidecar.entities) {
    const ap = ent.meta.anchor.pos;
    const id = ent.meta.id;
    setPerm(ap.x, ap.y, ap.z, PermissionCode.RED, `entity:${id}`);

    if ((id === "minecraft:painting" || id === "minecraft:item_frame" || id === "minecraft:glow_item_frame") && ent.meta.facing) {
      const fVec = DIR_VEC[ent.meta.facing];
      // Wall block directly behind hanging entity = anchor - facing
      if (id === "minecraft:painting") {
        for (const fp of getHangingEntityFootprint(ent)) {
          setPerm(fp.x, fp.y, fp.z, PermissionCode.RED, "painting_occupied_air");
          setReskinOrStrict(fp.x - fVec[0], fp.y - fVec[1], fp.z - fVec[2], PermissionCode.RED, "painting_support_wall", true);
        }
      } else {
        setReskinOrStrict(ap.x - fVec[0], ap.y - fVec[1], ap.z - fVec[2], PermissionCode.RED, "item_frame_support_wall", true);
      }
    } else if (id === "minecraft:armor_stand") {
      setPerm(ap.x, ap.y + 1, ap.z, PermissionCode.RED, "armor_stand_upper");
      setPerm(ap.x, ap.y - 1, ap.z, PermissionCode.YELLOW, "armor_stand_floor");
    } else {
      // Live mobs (cow/panda/llama/villager): protect 2-tall occupied column + standing floor + 1-block enclosure buffer
      setPerm(ap.x, ap.y + 1, ap.z, PermissionCode.RED, `mob_upper:${id}`);
      setPerm(ap.x, ap.y - 1, ap.z, PermissionCode.YELLOW, `mob_floor:${id}`);
      for (const [dx, dz] of HORIZ4) {
        setPerm(ap.x + dx, ap.y, ap.z + dz, PermissionCode.YELLOW, `mob_buffer:${id}`);
      }
      // Villager trading cell y+1 retaining barrier & ceiling lock (prevents villager escape over 1-tall workstations!)
      if (id === "minecraft:villager" || id === "minecraft:zombie_villager") {
        for (const [dx, dz] of HORIZ4) {
          if (blockAt(ap.x + dx, ap.y + 1, ap.z + dz) !== null) {
            setPerm(ap.x + dx, ap.y + 1, ap.z + dz, PermissionCode.YELLOW, `villager_stall_y1:${id}`);
          }
        }
        if (blockAt(ap.x, ap.y + 2, ap.z) !== null) {
          setPerm(ap.x, ap.y + 2, ap.z, PermissionCode.YELLOW, `villager_stall_ceiling:${id}`);
        }
      }
    }
  }

  // Pre-classify open ambient ocean water vs functional water (D-23):
  // Large perimeter-connected sea water at/below modal sea surface stays GREEN (buildable for struts/arches),
  // while waterfalls above sea level, farm canals, bubble columns, indoor pools, entity cells & dry-side retaining walls stay strictly protected!
  const isFluidBlock = (bid: string) =>
    bid === "minecraft:water" || bid === "minecraft:lava" || bid === "minecraft:bubble_column";
  const openAmbientOcean = new Uint8Array(vol);
  {
    const colTopWaterY = new Map<number, number>();
    let perimWaterCols = 0;
    for (let z = 0; z < size.z; z++) {
      for (let x = 0; x < size.x; x++) {
        if (x !== 0 && x !== size.x - 1 && z !== 0 && z !== size.z - 1) continue;
        for (let y = size.y - 1; y >= 0; y--) {
          if (isUnknownAt(x, y, z)) break;
          const b = blockAt(x, y, z);
          if (!b) continue;
          if (b.blockId === "minecraft:water") {
            colTopWaterY.set(y, (colTopWaterY.get(y) ?? 0) + 1);
            perimWaterCols++;
          }
          break;
        }
      }
    }
    if (perimWaterCols >= 16) {
      let seaSurfaceY = -1;
      let bestCount = 0;
      for (const [yVal, cnt] of colTopWaterY.entries()) {
        if (cnt > bestCount || (cnt === bestCount && yVal > seaSurfaceY)) {
          bestCount = cnt;
          seaSurfaceY = yVal;
        }
      }
      if (seaSurfaceY >= 0) {
        const isFunctionalWaterCell = (wx: number, wy: number, wz: number, wIdx: number): boolean => {
          if (wy > seaSurfaceY) return true;
          if (mask[wIdx]! >= PermissionCode.YELLOW) return true; // entity / mob / redstone cell
          for (const [dx, dy, dz] of DIRS6) {
            if (isUnknownAt(wx + dx, wy + dy, wz + dz)) return true;
            const nb = blockAt(wx + dx, wy + dy, wz + dz);
            if (!nb) continue;
            const nid = nb.blockId;
            if (
              nid === "minecraft:farmland" ||
              nid === "minecraft:soul_sand" ||
              nid === "minecraft:magma_block" ||
              nid === "minecraft:bubble_column" ||
              nid === "minecraft:packed_ice" ||
              nid === "minecraft:blue_ice" ||
              isRedstoneComponent(nid) ||
              isProtectedFunctionalBlock(nid)
            ) {
              return true;
            }
          }
          return false;
        };

        const seen = new Uint8Array(vol);
        const queue = new Int32Array(vol);
        let qh = 0, qt = 0;
        for (let y = 0; y <= seaSurfaceY; y++) {
          for (let z = 0; z < size.z; z++) {
            for (let x = 0; x < size.x; x++) {
              if (x !== 0 && x !== size.x - 1 && z !== 0 && z !== size.z - 1) continue;
              const idx = voxelIndex(x, y, z, size);
              if (seen[idx] || presence[idx] !== VoxelPresence.BLOCK) continue;
              if (palette[paletteIndices[idx]!]!.blockId !== "minecraft:water") continue;
              if (isFunctionalWaterCell(x, y, z, idx)) continue;
              seen[idx] = 1;
              queue[qt++] = idx;
            }
          }
        }
        while (qh < qt) {
          const cur = queue[qh++]!;
          const { x: cx, y: cy, z: cz } = coordsFromIndex(cur, size);
          for (const [dx, dy, dz] of DIRS6) {
            const nx = cx + dx, ny = cy + dy, nz = cz + dz;
            if (nx < 0 || ny < 0 || nz < 0 || nx >= size.x || ny > seaSurfaceY || nz >= size.z) continue;
            const ni = voxelIndex(nx, ny, nz, size);
            if (seen[ni] || presence[ni] !== VoxelPresence.BLOCK) continue;
            if (palette[paletteIndices[ni]!]!.blockId !== "minecraft:water") continue;
            if (isFunctionalWaterCell(nx, ny, nz, ni)) continue;
            seen[ni] = 1;
            queue[qt++] = ni;
          }
        }
        if (qt >= 64) {
          for (let k = 0; k < qt; k++) openAmbientOcean[queue[k]!] = 1;
        }
      }
    }
  }

  const isAquaticSubmergedBlock = (bid: string): boolean =>
    bid === "minecraft:seagrass" ||
    bid === "minecraft:tall_seagrass" ||
    bid === "minecraft:kelp" ||
    bid === "minecraft:kelp_plant" ||
    bid === "minecraft:sea_pickle" ||
    bid.includes("coral");
  const NATURAL_SEABED_IDS = new Set([
    "minecraft:stone", "minecraft:deepslate", "minecraft:dirt", "minecraft:coarse_dirt",
    "minecraft:grass_block", "minecraft:sand", "minecraft:red_sand", "minecraft:gravel",
    "minecraft:clay", "minecraft:mud", "minecraft:sandstone", "minecraft:tuff",
    "minecraft:granite", "minecraft:diorite", "minecraft:andesite", "minecraft:bedrock",
  ]);
  const isNaturalSeabedBlock = (bid: string): boolean =>
    NATURAL_SEABED_IDS.has(bid) || bid.endsWith("_ore");

  const hasDryCavityNeighbor = (wx: number, wy: number, wz: number): boolean => {
    for (const [dx, dy, dz] of DIRS6) {
      const nx = wx + dx, ny = wy + dy, nz = wz + dz;
      if (nx < 0 || ny < 0 || nz < 0 || nx >= size.x || ny >= size.y || nz >= size.z) continue;
      if (isUnknownAt(nx, ny, nz)) continue; // P0-01: never treat UNSET/SKIP as confirmed dry air!
      if (isConfirmedAirAt(nx, ny, nz)) return true; // confirmed dry air pocket behind this wall/floor!
      const nb = blockAt(nx, ny, nz);
      if (!nb) continue;
      if (isFluidBlock(nb.blockId) || nb.properties.waterlogged === "true" || isAquaticSubmergedBlock(nb.blockId)) {
        continue;
      }
      if (!getBlockPhysics(snapshot, nb).occludes) return true;
    }
    return false;
  };

  // Main voxel topological scan
  for (let i = 0; i < vol; i++) {
    if (presence[i] !== VoxelPresence.BLOCK) continue;
    const spec = palette[paletteIndices[i]!]!;
    const id = spec.blockId;
    const { x, y, z } = coordsFromIndex(i, size);

    // 1. Mod Firewall (D-13): ALL non-minecraft:* blocks RED + 1-block YELLOW buffer
    if (!id.startsWith("minecraft:")) {
      setPerm(x, y, z, PermissionCode.RED, `mod_block:${id}`);
      for (const [dx, dy, dz] of DIRS6) setPerm(x + dx, y + dy, z + dz, PermissionCode.YELLOW, "mod_buffer");
      continue;
    }

    // 1b. Special map/technical/command blocks with smart active vs creative decorative grading
    if (isProtectedSpecialBlock(id)) {
      if (COMMAND_BLOCK_IDS.has(id)) {
        if (activeCommandBlocks.has(i)) {
          setPerm(x, y, z, PermissionCode.RED, "active_command_block");
        } else if (buildProfile === "creative_landmark") {
          decorativeSpecialCandidates.push(i);
        } else {
          setPerm(x, y, z, PermissionCode.RED, `protected_special_block:${id}`);
        }
      } else if (STRUCT_JIGSAW_IDS.has(id)) {
        if (activeStructJigsaw.has(i)) {
          setPerm(x, y, z, PermissionCode.RED, `active_special_block:${id}`);
        } else if (buildProfile === "creative_landmark") {
          decorativeSpecialCandidates.push(i);
        } else {
          setPerm(x, y, z, PermissionCode.RED, `protected_special_block:${id}`);
        }
      } else {
        // barrier & light remain RED by default in all profiles
        setPerm(x, y, z, PermissionCode.RED, `protected_special_block:${id}`);
      }
    }

    // 1c. P0-10 (D-34): Existing unbreakable bedrock is strictly RED in survival_base
    // (cannot be demolished or replaced, independent of Y coordinate or material filter toggles).
    if (buildProfile === "survival_base" && id === "minecraft:bedrock") {
      setPerm(x, y, z, PermissionCode.RED, "survival_unbreakable_bedrock");
    }

    // 2. Functional blocks, containers, beds, signs, portals
    if (isProtectedFunctionalBlock(id)) {
      setPerm(x, y, z, PermissionCode.RED, `functional:${id}`);
      if (id === "minecraft:chest" || id === "minecraft:trapped_chest" || id === "minecraft:ender_chest") {
        setPerm(x, y + 1, z, PermissionCode.YELLOW, "chest_lid_clearance");
      }
      if (id.endsWith("shulker_box")) {
        const f = (spec.properties.facing as CardinalDir | undefined) ?? "up";
        const [dx, dy, dz] = DIR_VEC[f];
        setPerm(x + dx, y + dy, z + dz, PermissionCode.YELLOW, "shulker_open_clearance");
      }
      if (id === "minecraft:enchanting_table") {
        // Protect active bookshelves in the 5x5x2 ring (dx,dz in {-2,2}, dy in {0,1}) + 1-block air transmitter gap (Wave 4A B1)
        for (let dy = 0; dy <= 1; dy++) {
          for (let dz = -2; dz <= 2; dz++) {
            for (let dx = -2; dx <= 2; dx++) {
              if (Math.max(Math.abs(dx), Math.abs(dz)) === 2) {
                const b = blockAt(x + dx, y + dy, z + dz);
                if (b?.blockId === "minecraft:bookshelf") {
                  setPerm(x + dx, y + dy, z + dz, PermissionCode.RED, "enchanting_bookshelf");
                  const gx = x + Math.trunc(dx / 2);
                  const gy = y + dy;
                  const gz = z + Math.trunc(dz / 2);
                  if (isConfirmedAirAt(gx, gy, gz)) {
                    setPerm(gx, gy, gz, PermissionCode.YELLOW, "enchanting_air_gap");
                  }
                }
              }
            }
          }
        }
      }
      if (id === "minecraft:nether_portal") {
        for (const [dx, dy, dz] of DIRS6) {
          if (blockAt(x + dx, y + dy, z + dz)?.blockId === "minecraft:obsidian") {
            setPerm(x + dx, y + dy, z + dz, PermissionCode.RED, "nether_portal_frame");
          }
        }
      }
      // Lock sign attachment wall or standing floor so signs never pop off (inert solid wall may reskin in place!)
      if (id.endsWith("_wall_sign") && spec.properties.facing) {
        const [dx, dy, dz] = DIR_VEC[spec.properties.facing as CardinalDir];
        setReskinOrStrict(x - dx, y - dy, z - dz, PermissionCode.RED, "wall_sign_support", false);
      } else if (id.endsWith("_sign") && !id.includes("hanging")) {
        setReskinOrStrict(x, y - 1, z, PermissionCode.RED, "standing_sign_support", false);
      }
    }

    // 3. Farmland & crops + hydrating water protection (D-15)
    if (id === "minecraft:farmland" || isCropBlock(id)) {
      setPerm(x, y, z, PermissionCode.RED, "farmland_crop");
      if (id === "minecraft:farmland") {
        setPerm(x, y + 1, z, PermissionCode.YELLOW, "farmland_headroom");
      }
    }

    // 4. Fluids (water/lava/waterlogged): functional water locked YELLOW; open ambient ocean stays GREEN while still locking dry-side hull retaining walls!
    if (isFluidBlock(id) || spec.properties.waterlogged === "true") {
      const isOpenOcean = id === "minecraft:water" && openAmbientOcean[i] === 1;
      if (!isOpenOcean) {
        setPerm(x, y, z, PermissionCode.YELLOW, `fluid:${id}`);
      }
      const below = blockAt(x, y - 1, z);
      if (below && !isFluidBlock(below.blockId) && !isAquaticSubmergedBlock(below.blockId)) {
        // Lock dry-side hull floors AND any manmade underwater roof/hull touching open ocean (protects 2-thick hulls!),
        // while leaving pure natural ocean floor (stone/sand/dirt with no dry cavity behind) GREEN for strut footings!
        if (!isOpenOcean || !isNaturalSeabedBlock(below.blockId) || hasDryCavityNeighbor(x, y - 1, z)) {
          setReskinOrStrict(x, y - 1, z, PermissionCode.YELLOW, "fluid_floor", true);
        }
      }
      for (const [dx, dz] of HORIZ4) {
        const nb = blockAt(x + dx, y, z + dz);
        if (nb && !isFluidBlock(nb.blockId) && !isAquaticSubmergedBlock(nb.blockId)) {
          if (nb.blockId.endsWith("_sign") || nb.blockId.endsWith("_button") || nb.blockId.endsWith("_fence_gate")) {
            setPerm(x + dx, y, z + dz, PermissionCode.RED, "water_stop_fixture");
          } else if (isWoodenDoorBlock(nb.blockId)) {
            setPerm(x + dx, y, z + dz, PermissionCode.YELLOW, "fluid_wooden_door");
          } else if (!isOpenOcean || !isNaturalSeabedBlock(nb.blockId) || hasDryCavityNeighbor(x + dx, y, z + dz)) {
            setReskinOrStrict(x + dx, y, z + dz, PermissionCode.YELLOW, "fluid_retaining_wall", true);
          }
        }
      }
    }

    // 5. Ice boatway (D-15): packed_ice/blue_ice with 2-tall confirmed air above (never UNSET/SKIP!)
    if (id === "minecraft:packed_ice" || id === "minecraft:blue_ice") {
      if (isConfirmedAirAt(x, y + 1, z) && isConfirmedAirAt(x, y + 2, z)) {
        setPerm(x, y, z, PermissionCode.YELLOW, "ice_boatway_surface");
      }
    }

    // 6. Redstone & Mechanical Topological Locks (D-05 + Wave 4A creative decorative piston isolation)
    if (isRedstoneComponent(id)) {
      if (
        buildProfile === "creative_landmark" &&
        (id === "minecraft:piston" || id === "minecraft:sticky_piston") &&
        spec.properties.extended !== "true" &&
        !hasPistonTriggerWithinManhattan2(x, y, z)
      ) {
        setPerm(x, y, z, PermissionCode.ORANGE_RESKIN, "decorative_piston_creative");
        decorativePistonCandidates.push(i);
        continue;
      }
      setPerm(x, y, z, PermissionCode.RED, `redstone:${id}`);

      // Floor support under dust, active rails, repeaters, comparators, plates, standing redstone torch
      if (
        id === "minecraft:redstone_wire" || id === "minecraft:repeater" || id === "minecraft:comparator" ||
        id === "minecraft:redstone_torch" || id.endsWith("rail") || id.endsWith("_pressure_plate") ||
        id === "minecraft:lever" || id.endsWith("_button")
      ) {
        setReskinOrStrict(x, y - 1, z, PermissionCode.RED, "redstone_support_floor", false);
      }

      // Sloped active rail backing block protection (removing backing breaks ascending rail!)
      if (id.endsWith("rail") && spec.properties.shape) {
        const backDir = RAIL_SLOPE_BACKING_DIR[spec.properties.shape];
        if (backDir) {
          setReskinOrStrict(x + backDir[0], y, z + backDir[1], PermissionCode.RED, "rail_slope_backing", false);
        }
      }

      // Ceiling & wall attachment for redstone_wall_torch / lever / button / tripwire_hook
      if ((id === "minecraft:lever" || id.endsWith("_button")) && spec.properties.face === "ceiling") {
        setReskinOrStrict(x, y + 1, z, PermissionCode.RED, "redstone_ceiling_anchor", false);
      } else if (
        (id === "minecraft:redstone_wall_torch" || id === "minecraft:tripwire_hook" ||
          ((id === "minecraft:lever" || id.endsWith("_button")) && spec.properties.face === "wall")) &&
        spec.properties.facing
      ) {
        const [dx, dy, dz] = DIR_VEC[spec.properties.facing as CardinalDir];
        setReskinOrStrict(x - dx, y - dy, z - dz, PermissionCode.RED, "redstone_wall_anchor", false);
      }

      // Conductive neighbors around dust/repeaters/comparators/torches (inert solid may reskin to another inert solid!)
      if (
        id === "minecraft:redstone_wire" || id === "minecraft:repeater" || id === "minecraft:comparator" ||
        id === "minecraft:redstone_torch" || id === "minecraft:redstone_wall_torch"
      ) {
        for (const [dx, dy, dz] of DIRS6) {
          const nb = blockAt(x + dx, y + dy, z + dz);
          if (nb && getBlockPhysics(snapshot, nb).isRedstoneConductor) {
            setReskinOrStrict(x + dx, y + dy, z + dz, PermissionCode.RED, "redstone_conductive_neighbor", false);
          }
        }
      }

      // Climbing redstone wire diagonal cutoff protection: AIR stays strict YELLOW; existing solid inert cube may reskin in place (still cuts off identically!)
      if (id === "minecraft:redstone_wire") {
        for (const [dx, dz] of HORIZ4) {
          if (blockAt(x + dx, y + 1, z + dz)?.blockId === "minecraft:redstone_wire") {
            setReskinOrStrict(x, y + 1, z, PermissionCode.YELLOW, "climbing_wire_cutoff_air", false);
          }
        }
      }

      // Comparator reading container through solid block
      if (id === "minecraft:comparator" && spec.properties.facing) {
        const [dx, dy, dz] = DIR_VEC[spec.properties.facing as CardinalDir];
        // Facing points toward input (in MC comparator facing points opposite output, i.e., toward rear input)
        setPerm(x + dx, y + dy, z + dz, PermissionCode.RED, "comparator_input_block");
        setPerm(x + dx * 2, y + dy * 2, z + dz * 2, PermissionCode.RED, "comparator_behind_wall_source");
      }

      // Observer: watched front block + output rear block (NEVER touched by updateShape!)
      if (id === "minecraft:observer" && spec.properties.facing) {
        const [dx, dy, dz] = DIR_VEC[spec.properties.facing as CardinalDir];
        if (inBounds(x + dx, y + dy, z + dz)) {
          observerWatchedIndices.add(voxelIndex(x + dx, y + dy, z + dz, size));
          setPerm(x + dx, y + dy, z + dz, PermissionCode.RED, "observer_watched_face");
        }
        setPerm(x - dx, y - dy, z - dz, PermissionCode.RED, "observer_output_face");
      }

      // Note block: instrument base (y-1) + top air (y+1)
      if (id === "minecraft:note_block") {
        setPerm(x, y - 1, z, PermissionCode.RED, "noteblock_instrument_base");
        setPerm(x, y + 1, z, PermissionCode.RED, "noteblock_top_air");
      }

      // QC (Quasi-Connectivity) zone for pistons, dispensers, droppers: inert solid shell may reskin; inert stairs 1:1 shape-reskin; air stays strictly locked!
      if (id === "minecraft:piston" || id === "minecraft:sticky_piston" || id === "minecraft:dispenser" || id === "minecraft:dropper") {
        const setQcCell = (qx: number, qy: number, qz: number, fallback: PermissionCodeValue, reason: string) => {
          const qb = blockAt(qx, qy, qz);
          if (qb && isInertSolidConductor(qb, snapshot)) {
            setPerm(qx, qy, qz, PermissionCode.ORANGE_RESKIN, reason);
          } else if (qb && isInertStairBlock(qb.blockId)) {
            setPerm(qx, qy, qz, PermissionCode.YELLOW, "qc_stair_reskin");
          } else {
            setPerm(qx, qy, qz, fallback, reason);
          }
        };
        setQcCell(x, y + 1, z, PermissionCode.RED, "qc_zone");
        for (const [dx, dy, dz] of DIRS6) {
          setQcCell(x + dx, y + dy, z + dz, PermissionCode.RED, "qc_neighbor");
          setQcCell(x + dx, y + 1 + dy, z + dz, PermissionCode.YELLOW, "qc_upper_buffer");
        }
        if ((id === "minecraft:piston" || id === "minecraft:sticky_piston") && spec.properties.facing) {
          const [dx, dy, dz] = DIR_VEC[spec.properties.facing as CardinalDir];
          for (let step = 1; step <= 12; step++) {
            const px = x + dx * step, py = y + dy * step, pz = z + dz * step;
            if (!inBounds(px, py, pz)) break;
            if (isUnknownAt(px, py, pz)) {
              // P0-01: stop without assuming unknown neighbor is confirmed empty clearance
              break;
            }
            const pb = blockAt(px, py, pz);
            if (!pb) {
              setPerm(px, py, pz, PermissionCode.YELLOW, "piston_extension_clearance");
              break;
            }
            if (isAntiStickBlock(pb.blockId)) {
              setPerm(px, py, pz, PermissionCode.YELLOW, "piston_immovable_stop");
              break;
            }
            if (isMovableInertSolidConductor(pb, snapshot)) {
              setPerm(px, py, pz, PermissionCode.ORANGE_RESKIN, "piston_push_chain_movable");
            } else if (isInertStairBlock(pb.blockId)) {
              setPerm(px, py, pz, PermissionCode.YELLOW, "piston_push_chain_stair");
            } else {
              setPerm(px, py, pz, PermissionCode.RED, "piston_push_chain");
            }
          }
        }
      }

      // Sculk sensor wool occlusion protection
      if (id.includes("sculk_sensor")) {
        for (let dy = -2; dy <= 2; dy++) {
          for (let dz = -3; dz <= 3; dz++) {
            for (let dx = -3; dx <= 3; dx++) {
              if (blockAt(x + dx, y + dy, z + dz)?.blockId.endsWith("_wool")) {
                setPerm(x + dx, y + dy, z + dz, PermissionCode.YELLOW, "sculk_wool_occlusion");
              }
            }
          }
        }
      }
    }

    // 7. Slime / Honey block sticky domain + anti-stick YELLOW buffers
    if (id === "minecraft:slime_block" || id === "minecraft:honey_block") {
      setPerm(x, y, z, PermissionCode.RED, `sticky_block:${id}`);
      for (const [dx, dy, dz] of DIRS6) {
        const nb = blockAt(x + dx, y + dy, z + dz);
        if (nb && isAntiStickBlock(nb.blockId)) {
          setPerm(x + dx, y + dy, z + dz, PermissionCode.YELLOW, "slime_anti_stick_stop");
        } else {
          setPerm(x + dx, y + dy, z + dz, PermissionCode.YELLOW, "slime_adjacent_buffer");
        }
      }
    }
  }

  // 6b. Decision 1A + Wave 4A A5: Ordinary `minecraft:rail` strict port-connected BFS.
  // Any rail network port-connected to powered/detector/activator rails, or triggered by non-rail redstone/hoppers/minecarts
  // stays RED; parallel straight tracks 1 block apart NEVER merge into one locked network!
  const ordinaryRailSet = new Set<number>();
  for (let i = 0; i < vol; i++) {
    if (presence[i] !== VoxelPresence.BLOCK) continue;
    if (isOrdinaryRail(palette[paletteIndices[i]!]!.blockId)) {
      ordinaryRailSet.add(i);
    }
  }
  if (ordinaryRailSet.size > 0) {
    const minecartCells = new Set<number>();
    for (const ent of ir.sidecar.entities) {
      if (!ent.meta.id.endsWith("minecart")) continue;
      const ap = ent.meta.anchor.pos;
      if (inBounds(ap.x, ap.y, ap.z)) minecartCells.add(voxelIndex(ap.x, ap.y, ap.z, size));
      if (inBounds(ap.x, ap.y - 1, ap.z)) minecartCells.add(voxelIndex(ap.x, ap.y - 1, ap.z, size));
    }

    const activeRailVisited = new Set<number>();
    const railQueue: number[] = [];

    for (const idx of ordinaryRailSet) {
      const { x, y, z } = coordsFromIndex(idx, size);
      const selfSpec = palette[paletteIndices[idx]!]!;
      let isSeed = minecartCells.has(idx);
      if (!isSeed) {
        // Active rails (powered/detector/activator) seed ONLY via mutual shape/slope port alignment!
        for (const [dx, dy, dz] of getRailPortOffsets(selfSpec.properties.shape)) {
          const nx = x + dx, ny = y + dy, nz = z + dz;
          const nb = blockAt(nx, ny, nz);
          if (nb && isActiveRailBlockId(nb.blockId) && areRailsPortConnected(x, y, z, selfSpec, nx, ny, nz, nb)) {
            isSeed = true;
            break;
          }
        }
      }
      if (!isSeed) {
        // Direct non-rail redstone components adjacent to this rail (switches, torches, dust, hoppers, etc.)
        for (const [dx, dy, dz] of DIRS6) {
          const nb = blockAt(x + dx, y + dy, z + dz);
          if (nb && isRedstoneComponent(nb.blockId) && !isActiveRailBlockId(nb.blockId)) {
            isSeed = true;
            break;
          }
        }
      }
      if (!isSeed) {
        const below2 = blockAt(x, y - 2, z);
        if (below2 && below2.blockId === "minecraft:hopper") {
          isSeed = true;
        }
      }
      if (!isSeed) {
        for (const [dx, dy, dz] of DIRS6) {
          const cx = x + dx, cy = y + dy, cz = z + dz;
          const cond = blockAt(cx, cy, cz);
          if (!cond || !getBlockPhysics(snapshot, cond).isRedstoneConductor) continue;
          for (const [pdx, pdy, pdz] of DIRS6) {
            const px = cx + pdx, py = cy + pdy, pz = cz + pdz;
            if (px === x && py === y && pz === z) continue;
            const pNb = blockAt(px, py, pz);
            if (pNb && isRedstoneComponent(pNb.blockId) && !isActiveRailBlockId(pNb.blockId)) {
              isSeed = true;
              break;
            }
          }
          if (isSeed) break;
        }
      }
      if (isSeed) {
        activeRailVisited.add(idx);
        railQueue.push(idx);
      }
    }

    let head = 0;
    while (head < railQueue.length) {
      const curIdx = railQueue[head++]!;
      const { x, y, z } = coordsFromIndex(curIdx, size);
      const spec = palette[paletteIndices[curIdx]!]!;
      setPerm(x, y, z, PermissionCode.RED, "active_rail_network");
      setReskinOrStrict(x, y - 1, z, PermissionCode.RED, "redstone_support_floor", false);
      if (spec.properties.shape) {
        const backDir = RAIL_SLOPE_BACKING_DIR[spec.properties.shape];
        if (backDir) {
          setReskinOrStrict(x + backDir[0], y, z + backDir[1], PermissionCode.RED, "rail_slope_backing", false);
        }
      }
      for (const [dx, dy, dz] of getRailPortOffsets(spec.properties.shape)) {
        const nx = x + dx, ny = y + dy, nz = z + dz;
        if (!inBounds(nx, ny, nz)) continue;
        const nIdx = voxelIndex(nx, ny, nz, size);
        if (!ordinaryRailSet.has(nIdx) || activeRailVisited.has(nIdx)) continue;
        const nbSpec = palette[paletteIndices[nIdx]!]!;
        if (areRailsPortConnected(x, y, z, spec, nx, ny, nz, nbSpec)) {
          activeRailVisited.add(nIdx);
          railQueue.push(nIdx);
        }
      }
    }
  }

  // 6c. Non-dust vertical wall-signal column lock (Wave 1 P0, e.g. City 3 W4 instant vertical wallstone):
  // Detect vertical contiguous `*_wall` columns of height >= 6 with adjacent redstone / `*_trapdoor` / piston /
  // observer / detector_rail (top, bottom, or any of the 4 horizontal sides along the column).
  // Locks the wall column RED and its 4 horizontal neighbors READONLY (preserving higher locks) so neither direct
  // edits nor postEditSnap2Hop break the vertical wall-state cascade. Short (<6) or standalone decorative walls stay GREEN.
  const isWallBlock = (bid: string): boolean => bid.startsWith("minecraft:") && bid.endsWith("_wall");
  const isWallSignalTrigger = (bid: string): boolean =>
    isRedstoneComponent(bid) ||
    bid.endsWith("_trapdoor") ||
    bid === "minecraft:piston" ||
    bid === "minecraft:sticky_piston" ||
    bid === "minecraft:piston_head" ||
    bid === "minecraft:observer" ||
    bid === "minecraft:detector_rail";

  for (let z = 0; z < size.z; z++) {
    for (let x = 0; x < size.x; x++) {
      let y = 0;
      while (y < size.y) {
        const b = blockAt(x, y, z);
        if (!b || !isWallBlock(b.blockId)) {
          y++;
          continue;
        }
        const yStart = y;
        while (y + 1 < size.y) {
          const nb = blockAt(x, y + 1, z);
          if (!nb || !isWallBlock(nb.blockId)) break;
          y++;
        }
        const yEnd = y;
        y++;
        if (yEnd - yStart + 1 < 6) continue;

        let hasTriggerAdj = false;
        const topBlock = blockAt(x, yEnd + 1, z);
        if (topBlock && isWallSignalTrigger(topBlock.blockId)) hasTriggerAdj = true;
        const botBlock = blockAt(x, yStart - 1, z);
        if (!hasTriggerAdj && botBlock && isWallSignalTrigger(botBlock.blockId)) hasTriggerAdj = true;
        if (!hasTriggerAdj) {
          for (let cy = yStart; cy <= yEnd && !hasTriggerAdj; cy++) {
            for (const [dx, dz] of HORIZ4) {
              const side = blockAt(x + dx, cy, z + dz);
              if (side && isWallSignalTrigger(side.blockId)) {
                hasTriggerAdj = true;
                break;
              }
            }
          }
        }
        if (!hasTriggerAdj) continue;

        for (let cy = yStart; cy <= yEnd; cy++) {
          setPerm(x, cy, z, PermissionCode.RED, "wall_signal_column");
          for (const [dx, dz] of HORIZ4) {
            setPerm(x + dx, cy, z + dz, PermissionCode.READONLY, "wall_signal_neighbor");
          }
        }
        if (topBlock && topBlock.blockId.endsWith("_trapdoor")) {
          setPerm(x, yEnd + 1, z, PermissionCode.RED, "wall_signal_trigger");
        } else if (inBounds(x, yEnd + 1, z)) {
          setPerm(x, yEnd + 1, z, PermissionCode.READONLY, "wall_signal_cap");
        }
        if (botBlock && botBlock.blockId.endsWith("_trapdoor")) {
          setPerm(x, yStart - 1, z, PermissionCode.RED, "wall_signal_trigger");
        }
      }
    }
  }

  // 8. Custom intentional states (preserve original waterlogged / persistent decorative leaves from updateShape clobber).
  // Runs after 6b/6c so still-GREEN cells get CUSTOM_STATE without overriding READONLY wall-signal neighbors!
  for (let i = 0; i < vol; i++) {
    if (presence[i] !== VoxelPresence.BLOCK || mask[i] !== PermissionCode.GREEN) continue;
    const spec = palette[paletteIndices[i]!]!;
    const id = spec.blockId;
    if (spec.properties.waterlogged === "true" || (id.endsWith("_leaves") && spec.properties.persistent === "true")) {
      const { x, y, z } = coordsFromIndex(i, size);
      setPerm(x, y, z, PermissionCode.CUSTOM_STATE, "custom_intentional_state");
    }
  }

  let decorativeSpecialCount = 0;
  const decorativeSpecialSamples: Vec3[] = [];
  for (const candIdx of decorativeSpecialCandidates) {
    if (mask[candIdx] === PermissionCode.GREEN) {
      decorativeSpecialCount++;
      if (decorativeSpecialSamples.length < 16) {
        decorativeSpecialSamples.push(coordsFromIndex(candIdx, size));
      }
    }
  }

  let decorativePistonCount = 0;
  const decorativePistonSamples: Vec3[] = [];
  for (const candIdx of decorativePistonCandidates) {
    if (reasons.get(candIdx) === "decorative_piston_creative") {
      decorativePistonCount++;
      if (decorativePistonSamples.length < 16) {
        decorativePistonSamples.push(coordsFromIndex(candIdx, size));
      }
    }
  }

  let red = 0, yellow = 0, orangeReskin = 0, customState = 0, readonlyCount = 0, green = 0;
  for (let i = 0; i < vol; i++) {
    const p = mask[i]!;
    if (p === PermissionCode.RED) red++;
    else if (p === PermissionCode.YELLOW) yellow++;
    else if (p === PermissionCode.ORANGE_RESKIN) orangeReskin++;
    else if (p === PermissionCode.CUSTOM_STATE) customState++;
    else if (p === PermissionCode.READONLY) readonlyCount++;
    else green++;
  }

  const baseResult: LockComputationResult = {
    permissionMask: mask,
    lockReasons: reasons,
    observerWatchedIndices,
    ...(decorativeSpecialCount > 0
      ? {
          decorativeSpecialBlockNotice: {
            count: decorativeSpecialCount,
            samplePositions: decorativeSpecialSamples,
          },
        }
      : {}),
    ...(decorativePistonCount > 0
      ? {
          decorativePistonNotice: {
            count: decorativePistonCount,
            samplePositions: decorativePistonSamples,
          },
        }
      : {}),
    stats: { red, yellow, orangeReskin, customState, readonly: readonlyCount, green },
  };

  return options?.zoneRules && options.zoneRules.length > 0
    ? applyDecorativeRedstoneUnlock(ir, baseResult, options.zoneRules)
    : baseResult;
}

export function computeBaseVolumeHash(ir: CanonicalVoxelIR): string {
  const h = crypto.createHash("sha256");
  h.update(`${ir.edition}|${ir.dataVersion}|${ir.size.x}x${ir.size.y}x${ir.size.z}|`);
  h.update(ir.palette.map((p) => p.stateStr).join(";"));
  h.update(Buffer.from(ir.presence.buffer, ir.presence.byteOffset, ir.presence.byteLength));
  h.update(Buffer.from(ir.paletteIndices.buffer, ir.paletteIndices.byteOffset, ir.paletteIndices.byteLength));
  return h.digest("hex").slice(0, 16);
}

/** Deterministic canonical serializer handling raw NBT values (BigInt, TypedArrays, nbtify boxed Numbers, sorted object keys). */
export function canonicalizeForHash(val: unknown): string {
  if (val === null) return "null";
  if (val === undefined) return "undefined";
  const t = typeof val;
  if (t === "boolean") return val ? "b:true" : "b:false";
  if (t === "number") {
    const n = val as number;
    return Number.isNaN(n) ? "n:NaN" : Object.is(n, -0) ? "n:-0" : `n:${String(n)}`;
  }
  if (t === "bigint") return `bi:${(val as bigint).toString()}`;
  if (t === "string") return `s:${JSON.stringify(val)}`;
  if (val instanceof Number) {
    const tag = val.constructor?.name ?? "Number";
    const n = val.valueOf();
    return `${tag}:${Number.isNaN(n) ? "NaN" : Object.is(n, -0) ? "-0" : String(n)}`;
  }
  if (val instanceof Boolean) return `B:${String(val.valueOf())}`;
  if (val instanceof String) return `S:${JSON.stringify(val.valueOf())}`;
  if (ArrayBuffer.isView(val)) {
    const tag = val.constructor?.name ?? "TypedArray";
    if (val instanceof BigInt64Array || val instanceof BigUint64Array) {
      return `${tag}[${Array.from(val, (x) => x.toString()).join(",")}]`;
    }
    if (val instanceof DataView) {
      const bytes = new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
      return `${tag}[${Array.from(bytes, (x) => String(x)).join(",")}]`;
    }
    return `${tag}[${Array.from(val as unknown as ArrayLike<number>, (x) => String(x)).join(",")}]`;
  }
  if (Array.isArray(val)) {
    return `[${val.map((item) => canonicalizeForHash(item)).join(",")}]`;
  }
  if (val instanceof Map) {
    const entries = [...val.entries()]
      .map(([k, v]) => `${canonicalizeForHash(k)}=>${canonicalizeForHash(v)}`)
      .sort();
    return `Map{${entries.join(",")}}`;
  }
  if (val instanceof Set) {
    const items = [...val.values()].map((item) => canonicalizeForHash(item)).sort();
    return `Set[${items.join(",")}]`;
  }
  if (t === "object") {
    const obj = val as Record<string, unknown>;
    if (typeof obj.valueOf === "function") {
      const prim = obj.valueOf();
      if (prim !== val && (typeof prim === "number" || typeof prim === "bigint" || typeof prim === "boolean" || typeof prim === "string")) {
        const tag = (val as object).constructor?.name ?? "Box";
        return `${tag}:${canonicalizeForHash(prim)}`;
      }
    }
    const keys = Object.keys(obj).sort();
    const parts: string[] = [];
    for (const k of keys) {
      const v = obj[k];
      if (v === undefined) continue;
      parts.push(`${JSON.stringify(k)}:${canonicalizeForHash(v)}`);
    }
    return `{${parts.join(",")}}`;
  }
  return `u:${String(val)}`;
}

/**
 * Canonical deterministic SHA-256 hex hash of `RawNbtSidecar`
 * (`blockEntities`, `entities`, `pendingBlockTicks`, `pendingFluidTicks`, including `rawNbt`).
 */
export function computeSidecarHash(sidecar: RawNbtSidecar): string {
  const h = crypto.createHash("sha256");
  const feedSorted = (tag: string, items: readonly unknown[]) => {
    const encoded = items.map((item) => canonicalizeForHash(item)).sort();
    h.update(`${tag}:${encoded.length}\n`);
    for (const s of encoded) {
      h.update(`${s.length}:${s}\n`);
    }
  };
  feedSorted("BE", sidecar.blockEntities);
  feedSorted("ENT", sidecar.entities);
  feedSorted("PBT", sidecar.pendingBlockTicks);
  feedSorted("PFT", sidecar.pendingFluidTicks);
  return h.digest("hex");
}

export interface CanonicalIrContentDigestOptions {
  readonly dimensionId?: DimensionId;
  readonly worldBounds?: Bounds3;
}

export interface SiteIdentityDigestOptions {
  /**
   * When true, computes `compositeDigest` (and returned `sourceFileSha256`) purely from
   * `computeCanonicalIrContentDigest` — ZERO dependency on volatile `.litematic` export timestamps
   * or raw file SHA-256 bytes.
   */
  readonly contentOnly?: boolean;
  readonly worldBounds?: Bounds3;
}

/**
 * P1-09: Pure deterministic SHA-256 over canonical voxel grid + canonical `sidecarHash`
 * + `dataVersion` + `dimensionId` + optional `worldBounds` + frame origin/signedSize/negativeShift.
 * Invariant to palette ordering, unused/duplicate palette entries, volatile `.litematic` export
 * timestamps (`TimeCreated` / `TimeModified`), and `sourceFileSha256`.
 */
export function computeCanonicalIrContentDigest(
  ir: CanonicalVoxelIR,
  opts?: CanonicalIrContentDigestOptions,
): string {
  const vol = ir.size.x * ir.size.y * ir.size.z;
  const oldToCanon = new Int32Array(ir.palette.length).fill(-1);
  const canonPalette: string[] = [];
  const canonStateToId = new Map<string, number>();

  const CHUNK_VOXELS = 4096;
  const presChunk = Buffer.allocUnsafe(CHUNK_VOXELS);
  const idxChunk = Buffer.allocUnsafe(CHUNK_VOXELS * 4);
  const voxelHash = crypto.createHash("sha256");

  let chunkLen = 0;
  const flushChunk = () => {
    if (chunkLen === 0) return;
    voxelHash.update(presChunk.subarray(0, chunkLen));
    voxelHash.update(idxChunk.subarray(0, chunkLen * 4));
    chunkLen = 0;
  };

  for (let i = 0; i < vol; i++) {
    let pres = ir.presence[i]!;
    let cid = 0;
    if (pres === VoxelPresence.BLOCK) {
      const oldPi = ir.paletteIndices[i]!;
      const mapped = oldPi < oldToCanon.length ? oldToCanon[oldPi]! : -1;
      if (mapped === -2) {
        pres = VoxelPresence.AIR;
        cid = 0;
      } else if (mapped >= 0) {
        cid = mapped;
      } else {
        const spec = ir.palette[oldPi];
        if (spec && spec.blockId === "minecraft:air") {
          if (oldPi < oldToCanon.length) oldToCanon[oldPi] = -2;
          pres = VoxelPresence.AIR;
          cid = 0;
        } else {
          const stateStr = spec ? spec.stateStr : `__invalid_palette_idx_${oldPi}__`;
          const existing = canonStateToId.get(stateStr);
          if (existing !== undefined) {
            cid = existing;
          } else {
            cid = canonPalette.length;
            canonPalette.push(stateStr);
            canonStateToId.set(stateStr, cid);
          }
          if (oldPi < oldToCanon.length) oldToCanon[oldPi] = cid;
        }
      }
    }
    presChunk[chunkLen] = pres;
    idxChunk.writeUInt32LE(cid, chunkLen * 4);
    chunkLen++;
    if (chunkLen === CHUNK_VOXELS) flushChunk();
  }
  flushChunk();

  const gridHash = crypto.createHash("sha256");
  gridHash.update(`grid_v1|${ir.size.x}x${ir.size.y}x${ir.size.z}|pal:${canonPalette.length}\n`);
  for (const s of canonPalette) {
    gridHash.update(`${s.length}:${s}\n`);
  }
  gridHash.update(voxelHash.digest());
  const canonicalGridDigest = gridHash.digest("hex");

  const sidecarHash = computeSidecarHash(ir.sidecar);
  const frameOrigin: Vec3 = {
    x: ir.originalFrame.originalPosition.x,
    y: ir.originalFrame.originalPosition.y,
    z: ir.originalFrame.originalPosition.z,
  };
  const frameSignedSize: Vec3 = {
    x: ir.originalFrame.originalSignedSize.x,
    y: ir.originalFrame.originalSignedSize.y,
    z: ir.originalFrame.originalSignedSize.z,
  };
  const negativeShift: Vec3 = {
    x: ir.originalFrame.negativeShift.x,
    y: ir.originalFrame.negativeShift.y,
    z: ir.originalFrame.negativeShift.z,
  };
  const origMinCorner: Vec3 = {
    x: frameSignedSize.x < 0 ? frameOrigin.x + frameSignedSize.x + 1 : frameOrigin.x,
    y: frameSignedSize.y < 0 ? frameOrigin.y + frameSignedSize.y + 1 : frameOrigin.y,
    z: frameSignedSize.z < 0 ? frameOrigin.z + frameSignedSize.z + 1 : frameOrigin.z,
  };
  const effectiveMinCorner: Vec3 = {
    x: origMinCorner.x + negativeShift.x,
    y: origMinCorner.y + negativeShift.y,
    z: origMinCorner.z + negativeShift.z,
  };
  const wb = opts?.worldBounds;
  const worldBoundsStr = wb
    ? `${wb.min.x},${wb.min.y},${wb.min.z}..${wb.max.x},${wb.max.y},${wb.max.z}`
    : "";

  const h = crypto.createHash("sha256");
  h.update(
    [
      "canonical_ir_v1",
      ir.edition,
      String(ir.dataVersion),
      opts?.dimensionId ?? "",
      worldBoundsStr,
      `${frameOrigin.x},${frameOrigin.y},${frameOrigin.z}`,
      `${frameSignedSize.x},${frameSignedSize.y},${frameSignedSize.z}`,
      `${negativeShift.x},${negativeShift.y},${negativeShift.z}`,
      `${effectiveMinCorner.x},${effectiveMinCorner.y},${effectiveMinCorner.z}`,
      `${ir.size.x}x${ir.size.y}x${ir.size.z}`,
      canonicalGridDigest,
      sidecarHash,
    ].join("|"),
  );
  return h.digest("hex");
}

/**
 * Companion helper returning a timestamp-free `SiteIdentityDigest` whose `compositeDigest`
 * and `sourceFileSha256` are purely derived from `computeCanonicalIrContentDigest`.
 * Repeated world live reconciliations at different wall-clock times always yield 100% identical digests.
 */
export function computeStableSiteIdentityDigest(
  ir: CanonicalVoxelIR,
  opts?: CanonicalIrContentDigestOptions,
): SiteIdentityDigest {
  const contentDigest = computeCanonicalIrContentDigest(ir, opts);
  return computeSiteIdentityDigest(ir, contentDigest, opts?.dimensionId, {
    contentOnly: true,
    worldBounds: opts?.worldBounds,
  });
}

/**
 * Computes semantic `SiteIdentityDigest` binding voxel geometry + sidecar NBT + source file SHA-256 + coordinate frame.
 * Pass `{ contentOnly: true }` to compute a wall-clock/sourceFileSha256-independent digest via `computeCanonicalIrContentDigest`.
 */
export function computeSiteIdentityDigest(
  ir: CanonicalVoxelIR,
  sourceFileSha256: string,
  dimensionId?: DimensionId,
  opts?: SiteIdentityDigestOptions,
): SiteIdentityDigest {
  const geometryHash = computeBaseVolumeHash(ir);
  const sidecarHash = computeSidecarHash(ir.sidecar);
  const frameOrigin: Vec3 = {
    x: ir.originalFrame.originalPosition.x,
    y: ir.originalFrame.originalPosition.y,
    z: ir.originalFrame.originalPosition.z,
  };
  const frameSignedSize: Vec3 = {
    x: ir.originalFrame.originalSignedSize.x,
    y: ir.originalFrame.originalSignedSize.y,
    z: ir.originalFrame.originalSignedSize.z,
  };
  const negativeShift: Vec3 = {
    x: ir.originalFrame.negativeShift.x,
    y: ir.originalFrame.negativeShift.y,
    z: ir.originalFrame.negativeShift.z,
  };
  const origMinCorner: Vec3 = {
    x: frameSignedSize.x < 0 ? frameOrigin.x + frameSignedSize.x + 1 : frameOrigin.x,
    y: frameSignedSize.y < 0 ? frameOrigin.y + frameSignedSize.y + 1 : frameOrigin.y,
    z: frameSignedSize.z < 0 ? frameOrigin.z + frameSignedSize.z + 1 : frameOrigin.z,
  };
  const effectiveMinCorner: Vec3 = {
    x: origMinCorner.x + negativeShift.x,
    y: origMinCorner.y + negativeShift.y,
    z: origMinCorner.z + negativeShift.z,
  };

  if (opts?.contentOnly) {
    const contentDigest = computeCanonicalIrContentDigest(ir, {
      dimensionId,
      worldBounds: opts.worldBounds,
    });
    return {
      geometryHash,
      sidecarHash,
      sourceFileSha256: contentDigest,
      dataVersion: ir.dataVersion,
      ...(dimensionId !== undefined ? { dimensionId } : {}),
      frameOrigin,
      frameSignedSize,
      compositeDigest: contentDigest,
    };
  }

  const h = crypto.createHash("sha256");
  h.update(
    [
      "site_v2",
      geometryHash,
      sidecarHash,
      sourceFileSha256,
      String(ir.dataVersion),
      dimensionId ?? "",
      `${frameOrigin.x},${frameOrigin.y},${frameOrigin.z}`,
      `${frameSignedSize.x},${frameSignedSize.y},${frameSignedSize.z}`,
      `${negativeShift.x},${negativeShift.y},${negativeShift.z}`,
      `${effectiveMinCorner.x},${effectiveMinCorner.y},${effectiveMinCorner.z}`,
      `${ir.size.x}x${ir.size.y}x${ir.size.z}`,
    ].join("|"),
  );
  const compositeDigest = h.digest("hex");

  return {
    geometryHash,
    sidecarHash,
    sourceFileSha256,
    dataVersion: ir.dataVersion,
    ...(dimensionId !== undefined ? { dimensionId } : {}),
    frameOrigin,
    frameSignedSize,
    compositeDigest,
  };
}

export interface BuildSnapshotOptions {
  readonly buildProfile?: BuildProfile;
  readonly palettePolicy?: Partial<PalettePolicy>;
  readonly pins?: readonly SpatialIntentPin[];
  readonly baseDefectFingerprints?: ReadonlySet<DefectFingerprint>;
  readonly snapshot?: McVersionSnapshot;
  readonly customPackPaths?: readonly string[];
}

export function createBaseAnalysisSnapshot(
  ir: CanonicalVoxelIR,
  options: BuildSnapshotOptions = {},
): { readonly snapshot: BaseAnalysisSnapshot; readonly lockResult: LockComputationResult } {
  const mcSnap = options.snapshot ?? loadVersionSnapshotOrFallbackReadOnly(ir.dataVersion);
  const buildProfile: BuildProfile = options.buildProfile ?? "survival_base";
  const palettePolicy: PalettePolicy = {
    excludeSurvivalUnobtainable: options.palettePolicy?.excludeSurvivalUnobtainable ?? (buildProfile === "survival_base"),
    softPenalizeExpensive: options.palettePolicy?.softPenalizeExpensive ?? (buildProfile === "survival_base"),
    survivalTier: options.palettePolicy?.survivalTier,
    recycleFirst: options.palettePolicy?.recycleFirst ?? (buildProfile === "survival_base"),
    excludedBlockIds: options.palettePolicy?.excludedBlockIds ?? [],
    preferredBlockIds: options.palettePolicy?.preferredBlockIds ?? [],
  };
  const lockResult = computeTopologicalPermissionMask(ir, mcSnap, { buildProfile });
  const skeleton = extractHardFactSkeleton(ir, mcSnap, {
    includeRecycleStock: buildProfile === "survival_base" && palettePolicy.recycleFirst,
  });

  const versionPair: ProjectVersionPair = {
    edition: ir.edition,
    versionId: ir.versionId,
    targetDataVersion: ir.dataVersion,
    renderAssetSource: { customPackPaths: options.customPackPaths ? [...options.customPackPaths] : [], isProceduralFallback: false },
  };

  // Pre-screen available vanilla blocks by role (never creative-only when survival filter active)
  const excludedSet = new Set(palettePolicy.excludedBlockIds);
  const availableWall: string[] = [];
  const availableRoof: string[] = [];
  const availableTrim: string[] = [];
  for (const id of Object.keys(mcSnap.blocks)) {
    if (excludedSet.has(id)) continue;
    const phys = getBlockPhysics(mcSnap, { blockId: id, properties: {}, stateStr: id });
    if (palettePolicy.excludeSurvivalUnobtainable && phys.survivalClass === "C_CREATIVE_ONLY") continue;
    if (id.endsWith("_planks") || id.endsWith("_bricks") || id.endsWith("_concrete") || id.endsWith("_terracotta")) {
      availableWall.push(id);
    } else if (id.endsWith("_stairs") || id.endsWith("_slab")) {
      availableRoof.push(id);
    } else if (id.endsWith("_log") || id.endsWith("_wall") || id.endsWith("_fence")) {
      availableTrim.push(id);
    }
  }

  const baseSnapshot: BaseAnalysisSnapshot = {
    baseVolumeHash: computeBaseVolumeHash(ir),
    versionPair,
    buildProfile,
    palettePolicy,
    permissionMask: lockResult.permissionMask,
    baseDefectFingerprints: options.baseDefectFingerprints ?? new Set<DefectFingerprint>(),
    availablePaletteByRole: { wall: availableWall, roof: availableRoof, trim: availableTrim },
    pins: options.pins ?? [],
    skeleton,
  };

  return { snapshot: baseSnapshot, lockResult };
}
