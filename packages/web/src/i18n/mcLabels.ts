import type { Bounds3, HabitableStory, Vec3 } from "@renoblock/contracts";

/**
 * Player-friendly Chinese translations for Renoblock lock levels, lock reasons,
 * audit rule IDs/messages, MC block names, spatial floor/quadrant summaries, dark-spot clustering,
 * group paths, AI client labels, and stories (`docs/UI_DESIGN_SYSTEM.md`).
 */

export type LockTone = "red" | "orange" | "yellow" | "green" | "neutral";

export function formatLockLevel(level: string): {
  readonly label: string;
  readonly tone: LockTone;
  readonly hint: string;
} {
  switch (level) {
    case "RED":
      return { label: "红锁·禁改", tone: "red", hint: "红石核心、容器或实体直接依赖，禁止删除或改动" };
    case "ORANGE_RESKIN":
      return { label: "橙锁·仅改面皮", tone: "orange", hint: "只允许原地换成同类实心方块，禁止挖空或改半透明/非实心" };
    case "YELLOW":
      return { label: "黄锁·慎改", tone: "yellow", hint: "功能流体、生物围栏或缓冲区，仅限碰撞体积等价替换" };
    case "CUSTOM_STATE":
      return { label: "自定义态", tone: "neutral", hint: "保留原建筑含水或常绿树叶等刻意状态" };
    case "READONLY":
      return { label: "锁定区", tone: "red", hint: "被用户 3D 区域规则严格锁定保护" };
    default:
      return { label: "绿灯·自由改", tone: "green", hint: "无物理依赖，可自由增删与塑形" };
  }
}

// --- Compositional Official-Style Chinese Minecraft Block Name Lookup ---

const BLOCK_EXACT_ZH: Readonly<Record<string, string>> = {
  air: "空气",
  cave_air: "洞穴空气",
  void_air: "虚空空气",
  stone: "石头",
  smooth_stone: "平滑石头",
  cobblestone: "圆石",
  mossy_cobblestone: "苔石",
  granite: "花岗岩",
  polished_granite: "磨制花岗岩",
  diorite: "闪长岩",
  polished_diorite: "磨制闪长岩",
  andesite: "安山岩",
  polished_andesite: "磨制安山岩",
  deepslate: "深板岩",
  cobbled_deepslate: "深板岩圆石",
  polished_deepslate: "磨制深板岩",
  deepslate_bricks: "深板岩砖",
  cracked_deepslate_bricks: "裂纹深板岩砖",
  deepslate_tiles: "深板岩瓦",
  cracked_deepslate_tiles: "裂纹深板岩瓦",
  chiseled_deepslate: "雕纹深板岩",
  reinforced_deepslate: "强化深板岩",
  tuff: "凝灰岩",
  polished_tuff: "磨制凝灰岩",
  tuff_bricks: "凝灰岩砖",
  chiseled_tuff: "雕纹凝灰岩",
  chiseled_tuff_bricks: "雕纹凝灰岩砖",
  calcite: "方解石",
  dripstone_block: "滴水石块",
  blackstone: "黑石",
  polished_blackstone: "磨制黑石",
  polished_blackstone_bricks: "磨制黑石砖",
  cracked_polished_blackstone_bricks: "裂纹磨制黑石砖",
  chiseled_polished_blackstone: "雕纹磨制黑石",
  gilded_blackstone: "镶金黑石",
  basalt: "玄武岩",
  polished_basalt: "磨制玄武岩",
  smooth_basalt: "平滑玄武岩",
  stone_bricks: "石砖",
  mossy_stone_bricks: "苔石砖",
  cracked_stone_bricks: "裂纹石砖",
  chiseled_stone_bricks: "雕纹石砖",
  bricks: "红砖块",
  mud: "泥巴",
  packed_mud: "泥坯",
  mud_bricks: "泥砖",
  sand: "沙子",
  red_sand: "红沙",
  sandstone: "砂岩",
  smooth_sandstone: "平滑砂岩",
  cut_sandstone: "切制砂岩",
  chiseled_sandstone: "雕纹砂岩",
  red_sandstone: "红砂岩",
  smooth_red_sandstone: "平滑红砂岩",
  cut_red_sandstone: "切制红砂岩",
  chiseled_red_sandstone: "雕纹红砂岩",
  gravel: "沙砾",
  clay: "黏土块",
  dirt: "泥土",
  coarse_dirt: "砂土",
  rooted_dirt: "缠根泥土",
  podzol: "灰化土",
  mycelium: "菌丝体",
  grass_block: "草方块",
  dirt_path: "土径",
  farmland: "耕地",
  moss_block: "苔藓块",
  moss_carpet: "覆地苔藓",
  pale_moss_block: "苍白苔藓块",
  pale_moss_carpet: "苍白覆地苔藓",
  quartz_block: "石英块",
  smooth_quartz: "平滑石英块",
  quartz_bricks: "石英砖",
  quartz_pillar: "石英柱",
  chiseled_quartz_block: "雕纹石英块",
  prismarine: "海晶石",
  prismarine_bricks: "海晶石砖",
  dark_prismarine: "暗海晶石",
  sea_lantern: "海晶灯",
  glowstone: "荧石",
  shroomlight: "菌光体",
  ochre_froglight: "赭黄蛙明灯",
  verdant_froglight: "青翠蛙明灯",
  pearlescent_froglight: "珠光蛙明灯",
  end_rod: "末地烛",
  lantern: "灯笼",
  soul_lantern: "灵魂灯笼",
  torch: "火把",
  wall_torch: "墙上的火把",
  soul_torch: "灵魂火把",
  soul_wall_torch: "墙上的灵魂火把",
  redstone_torch: "红石火把",
  redstone_wall_torch: "墙上的红石火把",
  redstone_lamp: "红石灯",
  redstone_wire: "红石粉",
  redstone_block: "红石块",
  repeater: "红石中继器",
  comparator: "红石比较器",
  observer: "侦测器",
  piston: "活塞",
  sticky_piston: "黏性活塞",
  dispenser: "发射器",
  dropper: "投掷器",
  crafter: "合成器",
  hopper: "漏斗",
  lever: "拉杆",
  tripwire_hook: "绊线钩",
  tripwire: "绊线",
  target: "标靶",
  note_block: "音符盒",
  jukebox: "唱片机",
  daylight_detector: "阳光探测器",
  sculk_sensor: "幽匿感测体",
  calibrated_sculk_sensor: "校频幽匿感测体",
  rail: "铁轨",
  powered_rail: "动力铁轨",
  detector_rail: "探测铁轨",
  activator_rail: "激活铁轨",
  glass: "玻璃",
  glass_pane: "玻璃板",
  tinted_glass: "遮光玻璃",
  iron_bars: "铁栏杆",
  chain: "锁链",
  iron_chain: "铁锁链",
  water: "水",
  lava: "岩浆",
  ice: "冰",
  packed_ice: "浮冰",
  blue_ice: "蓝冰",
  snow: "雪片",
  snow_block: "雪块",
  obsidian: "黑曜石",
  crying_obsidian: "哭泣的黑曜石",
  bedrock: "基岩",
  netherrack: "下界岩",
  nether_bricks: "下界砖块",
  red_nether_bricks: "红色下界砖块",
  cracked_nether_bricks: "裂纹下界砖块",
  chiseled_nether_bricks: "雕纹下界砖块",
  soul_sand: "灵魂沙",
  soul_soil: "灵魂土",
  magma_block: "岩浆块",
  end_stone: "末地石",
  end_stone_bricks: "末地石砖",
  purpur_block: "紫珀块",
  purpur_pillar: "紫珀柱",
  iron_block: "铁块",
  gold_block: "金块",
  diamond_block: "钻石块",
  emerald_block: "绿宝石块",
  netherite_block: "下界合金块",
  lapis_block: "青金石块",
  coal_block: "煤炭块",
  amethyst_block: "紫水晶块",
  copper_block: "铜块",
  chest: "箱子",
  trapped_chest: "陷阱箱",
  ender_chest: "末影箱",
  barrel: "木桶",
  crafting_table: "工作台",
  furnace: "熔炉",
  blast_furnace: "高炉",
  smoker: "烟熏炉",
  anvil: "铁砧",
  chipped_anvil: "开裂的铁砧",
  damaged_anvil: "损坏的铁砧",
  enchanting_table: "附魔台",
  bookshelf: "书架",
  chiseled_bookshelf: "雕纹书架",
  brewing_stand: "酿造台",
  cauldron: "炼药锅",
  water_cauldron: "装有水的炼药锅",
  lava_cauldron: "装有岩浆的炼药锅",
  lectern: "讲台",
  loom: "织布机",
  cartography_table: "制图台",
  smithing_table: "锻造台",
  fletching_table: "制箭台",
  stonecutter: "切石机",
  grindstone: "砂轮",
  composter: "堆肥桶",
  beacon: "信标",
  conduit: "潮涌核心",
  bell: "钟",
  campfire: "营火",
  soul_campfire: "灵魂营火",
  ladder: "梯子",
  scaffolding: "脚手架",
  hay_block: "干草块",
  bone_block: "骨块",
  slime_block: "黏液块",
  honey_block: "蜂蜜块",
  honeycomb_block: "蜜脾块",
  terracotta: "陶瓦",
  bamboo_mosaic: "竹马赛克",
  bamboo_block: "竹块",
  flower_pot: "花盆",
  azalea: "杜鹃花丛",
  flowering_azalea: "盛开的杜鹃花丛",
  short_grass: "矮草",
  tall_grass: "高草丛",
  fern: "蕨",
  vine: "藤蔓",
  glow_lichen: "发光地衣",
  lily_pad: "睡莲",
  sugar_cane: "甘蔗",
  wheat: "小麦",
  carrots: "胡萝卜",
  potatoes: "马铃薯",
  beetroots: "甜菜根",
  pumpkin: "南瓜",
  carved_pumpkin: "雕刻南瓜",
  jack_o_lantern: "南瓜灯",
  melon: "西瓜",
  tnt: "TNT",
  sponge: "海绵",
  wet_sponge: "湿海绵",
  books: "书架",
  lightning_rod: "避雷针",
  copper_bulb: "铜灯",
  copper_grate: "铜格栅",
  copper_chest: "铜箱子",
  exposed_copper_chest: "斑驳的铜箱子",
  weathered_copper_chest: "锈蚀的铜箱子",
  oxidized_copper_chest: "氧化的铜箱子",
  heavy_weighted_pressure_plate: "重质测重压力板",
  light_weighted_pressure_plate: "轻质测重压力板",
  iron_door: "铁门",
  iron_trapdoor: "铁活板门",
  copper_door: "铜门",
  copper_trapdoor: "铜活板门",
  shulker_box: "潜影盒",
  command_block: "命令方块",
  chain_command_block: "连锁型命令方块",
  repeating_command_block: "循环型命令方块",
  barrier: "屏障",
  light: "光源方块",
  spawner: "刷怪笼",
};

const COLOR_PREFIX_ZH: readonly (readonly [string, string])[] = [
  ["light_gray_", "淡灰色"],
  ["light_blue_", "淡蓝色"],
  ["white_", "白色"],
  ["orange_", "橙色"],
  ["magenta_", "品红色"],
  ["yellow_", "黄色"],
  ["lime_", "黄绿色"],
  ["pink_", "粉红色"],
  ["gray_", "灰色"],
  ["cyan_", "青色"],
  ["purple_", "紫色"],
  ["blue_", "蓝色"],
  ["brown_", "棕色"],
  ["green_", "绿色"],
  ["red_", "红色"],
  ["black_", "黑色"],
];

const MATERIAL_PREFIX_ZH: readonly (readonly [string, string])[] = [
  ["waxed_", "涂蜡"],
  ["stripped_", "去皮"],
  ["cracked_", "裂纹"],
  ["mossy_", "苔"],
  ["chiseled_", "雕纹"],
  ["polished_", "磨制"],
  ["smooth_", "平滑"],
  ["cut_", "切制"],
  ["cobbled_", "圆"],
  ["exposed_", "斑驳"],
  ["weathered_", "锈蚀"],
  ["oxidized_", "氧化"],
  ["dark_oak", "深色橡木"],
  ["pale_oak", "苍白橡木"],
  ["oak", "橡木"],
  ["spruce", "云杉木"],
  ["birch", "白桦木"],
  ["jungle", "丛林木"],
  ["acacia", "金合欢木"],
  ["mangrove", "红树木"],
  ["cherry", "樱花木"],
  ["crimson", "绯红木"],
  ["warped", "诡异木"],
  ["bamboo_mosaic", "竹马赛克"],
  ["bamboo", "竹"],
  ["deepslate_brick", "深板岩砖"],
  ["deepslate_tile", "深板岩瓦"],
  ["deepslate", "深板岩"],
  ["blackstone_brick", "黑石砖"],
  ["blackstone", "黑石"],
  ["stone_brick", "石砖"],
  ["mud_brick", "泥砖"],
  ["tuff_brick", "凝灰岩砖"],
  ["tuff", "凝灰岩"],
  ["red_nether_brick", "红下界砖"],
  ["nether_brick", "下界砖"],
  ["end_stone_brick", "末地石砖"],
  ["prismarine_brick", "海晶石砖"],
  ["dark_prismarine", "暗海晶石"],
  ["prismarine", "海晶石"],
  ["red_sandstone", "红砂岩"],
  ["sandstone", "砂岩"],
  ["granite", "花岗岩"],
  ["diorite", "闪长岩"],
  ["andesite", "安山岩"],
  ["cobblestone", "圆石"],
  ["stone", "石"],
  ["brick", "红砖"],
  ["quartz", "石英"],
  ["purpur", "紫珀"],
  ["copper", "铜"],
  ["iron", "铁"],
  ["gold", "金"],
  ["diamond", "钻石"],
  ["emerald", "绿宝石"],
  ["lapis", "青金石"],
  ["redstone", "红石"],
  ["coal", "煤矿"],
];

const SUFFIX_SHAPE_ZH: readonly (readonly [string, string])[] = [
  ["_concrete_powder", "混凝土粉末"],
  ["_glazed_terracotta", "带釉陶瓦"],
  ["_stained_glass_pane", "染色玻璃板"],
  ["_stained_glass", "染色玻璃"],
  ["_pressure_plate", "压力板"],
  ["_wall_hanging_sign", "墙上悬挂告示牌"],
  ["_hanging_sign", "悬挂式告示牌"],
  ["_wall_sign", "墙上告示牌"],
  ["_wall_banner", "墙上旗帜"],
  ["_fence_gate", "栅栏门"],
  ["_shulker_box", "潜影盒"],
  ["_terracotta", "陶瓦"],
  ["_concrete", "混凝土"],
  ["_trapdoor", "活板门"],
  ["_planks", "木板"],
  ["_stairs", "楼梯"],
  ["_button", "按钮"],
  ["_carpet", "地毯"],
  ["_banner", "旗帜"],
  ["_candle", "蜡烛"],
  ["_leaves", "树叶"],
  ["_fence", "栅栏"],
  ["_hyphae", "菌核"],
  ["_bricks", "砖"],
  ["_tiles", "瓦"],
  ["_grate", "格栅"],
  ["_chest", "箱子"],
  ["_bulb", "灯"],
  ["_slab", "台阶"],
  ["_wall", "墙"],
  ["_door", "门"],
  ["_wool", "羊毛"],
  ["_sign", "告示牌"],
  ["_stem", "菌柄"],
  ["_wood", "木"],
  ["_log", "原木"],
  ["_bed", "床"],
  ["_ore", "矿石"],
  ["_block", "块"],
];

export function formatShortBlockId(blockId: string | null | undefined): string {
  if (!blockId || blockId === "minecraft:air" || blockId === "minecraft:cave_air" || blockId === "minecraft:void_air") {
    return "空气";
  }
  return blockId.startsWith("minecraft:") ? blockId.slice("minecraft:".length) : blockId;
}

/** Formats a Minecraft block ID into natural official Chinese (e.g. `minecraft:polished_andesite` -> `磨制安山岩`). */
export function formatMcBlockName(blockId: string | null | undefined): string {
  if (!blockId) return "空气";
  if (!blockId.startsWith("minecraft:") && blockId.includes(":")) {
    return `模组方块 (${blockId})`;
  }
  const raw = formatShortBlockId(blockId);
  const direct = BLOCK_EXACT_ZH[raw];
  if (direct) return direct;

  let rest = raw;
  let prefixZh = "";

  // Strip modifier prefixes (waxed_, stripped_, polished_, oxidized_, etc.)
  let matchedPrefix = true;
  while (matchedPrefix) {
    matchedPrefix = false;
    for (const [k, zh] of COLOR_PREFIX_ZH) {
      if (rest.startsWith(k)) {
        prefixZh += zh;
        rest = rest.slice(k.length);
        matchedPrefix = true;
        break;
      }
    }
    if (matchedPrefix) continue;
    for (const [k, zh] of MATERIAL_PREFIX_ZH) {
      if (k.endsWith("_") && rest.startsWith(k)) {
        prefixZh += zh;
        rest = rest.slice(k.length);
        matchedPrefix = true;
        break;
      }
    }
  }

  if (BLOCK_EXACT_ZH[rest]) {
    return `${prefixZh}${BLOCK_EXACT_ZH[rest]}`;
  }

  let suffixZh = "";
  for (const [suf, zh] of SUFFIX_SHAPE_ZH) {
    if (rest.endsWith(suf)) {
      suffixZh = zh;
      rest = rest.slice(0, -suf.length);
      break;
    }
  }

  let matZh = BLOCK_EXACT_ZH[rest] ?? "";
  if (!matZh && rest) {
    for (const [k, zh] of MATERIAL_PREFIX_ZH) {
      if (!k.endsWith("_") && rest === k) {
        matZh = zh;
        break;
      }
    }
  }

  if (matZh || (prefixZh && suffixZh)) {
    // Avoid awkward "橡木木板" -> "橡木板"
    const combined = `${prefixZh}${matZh}${suffixZh}`
      .replace(/木木板$/g, "木板")
      .replace(/砖砖$/g, "砖")
      .replace(/瓦瓦$/g, "瓦")
      .replace(/石石$/g, "石");
    return combined || raw;
  }
  return raw;
}

export function formatLockReason(reason?: string): string {
  if (!reason) return "";
  if (reason.startsWith("redstone:")) {
    return `红石元件（${formatMcBlockName(reason.slice(9))}）`;
  }
  if (reason.startsWith("block_entity:")) {
    return `容器或功能方块（${formatMcBlockName(reason.slice(13))}）`;
  }
  if (reason.startsWith("entity:")) {
    return `实体附着保护（${formatShortBlockId(reason.slice(7))}）`;
  }
  if (reason.startsWith("fluid:")) {
    return `功能性流体（${formatMcBlockName(reason.slice(6))}）`;
  }
  if (reason.startsWith("mod_block:")) {
    return `模组自定义方块（${reason.slice(10)}）`;
  }
  if (reason.startsWith("villager_stall_")) {
    return "村民交易亭防逃逸/防窒息保护";
  }
  if (reason.startsWith("user_zone_locked:") || reason.startsWith("user_landmark_strict:")) {
    return "你在工作台锁定的禁改区域";
  }

  const EXACT: Readonly<Record<string, string>> = {
    painting_support_wall: "挂画背墙（仅可原地换实心材质）",
    item_frame_support_wall: "展示框背墙（仅可原地换实心材质）",
    wall_sign_support: "壁挂告示牌背墙（仅可原地换实心材质）",
    standing_sign_support: "立式告示牌底座（不可挖空）",
    chest_lid_clearance: "箱盖上方开盖空间（不可放不透明实心块）",
    shulker_open_clearance: "潜影盒开启空间（不可堵死）",
    enchanting_bookshelf: "附魔台有效书架环",
    nether_portal_frame: "下界传送门黑曜石框",
    farmland_crop: "耕地与农作物保护",
    farmland_headroom: "耕地上方生长空间",
    fluid_floor: "挡水/挡岩浆底板（仅可原位换实心材质）",
    fluid_retaining_wall: "防水/防岩浆围墙（仅可原位换实心材质）",
    fluid_wooden_door: "挡水木门（保持原朝向与开关状态）",
    water_stop_fixture: "挡水牌/按钮/栅栏门",
    ice_boatway_surface: "冰道高速航路表面",
    redstone_support_floor: "红石线路承托地板（仅可换实心导电块）",
    redstone_ceiling_anchor: "红石开关顶面附着块",
    redstone_wall_anchor: "红石火把/拉杆侧墙附着块",
    active_rail_network: "连着动力轨/红石/漏斗或矿车的活跃铁轨网",
    rail_slope_backing: "斜坡铁轨侧后方承托方块（不可挖空）",
    qc_zone: "活塞/发射器准连接敏感区",
    qc_neighbor: "红石机械邻接区",
    qc_upper_buffer: "活塞上方缓冲格",
    qc_stair_reskin: "红石邻接楼梯（仅限同形同向换材质）",
    piston_push_chain: "活塞推杆链路（不可改动）",
    piston_push_chain_movable: "活塞可推实心块（仅可换同类可推动方块）",
    piston_push_chain_stair: "活塞可推楼梯（仅限同形同向换材质）",
    piston_extension_clearance: "活塞伸出净空区",
    piston_immovable_stop: "活塞不可推动止挡块",
    slime_anti_stick_stop: "黏液块/蜂蜜块防粘止挡块",
    slime_adjacent_buffer: "黏液块/蜂蜜块邻接隔离区",
    sculk_wool_occlusion: "幽匿感测体隔音羊毛",
    mob_buffer: "生物围栏防逃逸边界",
    mob_floor: "生物站立承托地面",
    armor_stand_floor: "盔甲架底座支撑",
    custom_intentional_state: "保留原始含水或常绿树叶状态",
    observer_watch_face: "侦测器正对监测面（严禁改动）",
    outside_base_bounds: "外扩新增区域（自由区）",
  };
  return EXACT[reason] ?? reason;
}

// All audit rule IDs aligned 1:1 with `packages/core/src/audit.ts` & `packages/daemon/src/project-store.ts`!
const AUDIT_RULE_TITLES: Readonly<Record<string, string>> = {
  FLOATING_26ADJ: "方块悬空（未可靠接地或仅搭在树叶上）",
  UNSUPPORTED_ATTACHMENT: "灯笼、火把或铁轨缺少承托方块",
  CHEST_LID_BLOCKED: "箱盖被上方方块卡死无法打开",
  LAVA_FIRE_HAZARD: "岩浆离木头过近，可能起火烧房",
  VILLAGER_STALL_BREACH: "村民交易格防护破损或存在窒息风险",
  UNSEALED_PANE_DIAGONAL_GAP: "斜角玻璃板接缝漏空（建议补角柱或改整块玻璃）",
  UNSKINNED_EXTERIOR_PATCH: "外墙零星漏改（仍有原版旧方块，可检查是否漏刷）",
  SPAWN_DARK_SPOT: "光照不足，生存模式下可能刷怪",
  CREATIVE_ONLY_BLOCK: "用到了生存无法获取的创造方块",
  CLASS_C_CREATIVE_BLOCK: "用到了生存无法获取的创造方块",
  SURVIVAL_UNBREAKABLE_DEMOLITION: "生存模式无法拆除或替换基岩",
  UNPERSISTENT_LEAF: "新放的树叶未锁定常绿（生存下会自然腐烂）",
  LEAF_WILL_DECAY: "新放的树叶未锁定常绿（生存下会自然腐烂）",
  BLOCKED_CORE_ROUTE: "原有门厅或常用生活通道被堵住",
  PASSABILITY_BLOCKED: "原有门厅或常用生活通道被堵住",
  UNWAXED_COPPER: "新增铜方块未涂蜡（生存下会随时间氧化变绿）",
  HANGING_NO_SUPPORT: "挂画或展示框背后缺少承托墙面",
  HANGING_OCCLUDED: "挂画或展示框被前方方块遮挡挤掉",
  OUTWARD_EXPANSION_OVERLAP_HINT: "外扩改造超出原蓝图范围（贴回存档时留意周边）",
  USER_BANNED_BLOCK: "用到了你在黑名单里禁用的方块",
  PALETTE_BANNED_BLOCK: "用到了你在黑名单里禁用的方块",
  LOCK_VIOLATION: "试图改动受保护的红石或容器区",
  ZONE_LOCKED_VIOLATION: "改动落入了你锁定的禁改区域",
};

export function formatAuditRuleTitle(ruleId: string): string {
  return AUDIT_RULE_TITLES[ruleId] ?? "其他结构提醒";
}

export function extractAuditBlockHint(rawMessage: string): string {
  const m = /minecraft:[a-z0-9_]+/.exec(rawMessage);
  return m ? formatMcBlockName(m[0]) : "";
}

export function formatAuditMessage(ruleId: string, rawMessage: string): string {
  if (/[\u4e00-\u9fa5]/.test(rawMessage)) return rawMessage;
  const title = AUDIT_RULE_TITLES[ruleId];
  const block = extractAuditBlockHint(rawMessage);
  if (title) return block ? `${title}（涉及：${block}）` : title;
  return block ? `请检查此处的 ${block}` : "请透视定位查看此处方块";
}

/** Converts a raw base-anchored coordinate into human-friendly floor + compass location (e.g. "2 层 · 东侧"). */
export function formatSpatialLocation(
  pos: Vec3,
  stories: readonly HabitableStory[],
  builtBounds?: Bounds3,
): string {
  let floorPart = "";
  if (stories.length > 0) {
    const sorted = [...stories].sort((a, b) => a.yFloor - b.yFloor);
    for (let i = 0; i < sorted.length; i++) {
      const st = sorted[i]!;
      if (pos.y >= st.yFloor - 1 && pos.y <= st.ceilingY) {
        const tag = st.floorTag as string | undefined;
        if (tag === "basement") floorPart = "地下层";
        else if (tag === "rooftop") floorPart = "屋顶层";
        else if (tag === "skylight_deck") floorPart = `${i + 1} 层天窗`;
        else floorPart = `${i + 1} 层`;
        break;
      }
    }
    if (!floorPart) {
      const lowest = sorted[0]!;
      const highest = sorted[sorted.length - 1]!;
      if (pos.y < lowest.yFloor - 1) floorPart = "地下";
      else if (pos.y > highest.ceilingY) floorPart = "屋顶";
    }
  }
  if (!floorPart && builtBounds) {
    const spanY = Math.max(1, builtBounds.max.y - builtBounds.min.y);
    const relY = (pos.y - builtBounds.min.y) / spanY;
    floorPart = relY < 0.25 ? "底层" : relY > 0.78 ? "顶部" : "中层";
  }

  let dirPart = "中部";
  if (builtBounds) {
    const cx = (builtBounds.min.x + builtBounds.max.x) * 0.5;
    const cz = (builtBounds.min.z + builtBounds.max.z) * 0.5;
    const rx = Math.max(2, (builtBounds.max.x - builtBounds.min.x) * 0.18);
    const rz = Math.max(2, (builtBounds.max.z - builtBounds.min.z) * 0.18);
    const ew = pos.x > cx + rx ? "东" : pos.x < cx - rx ? "西" : "";
    const ns = pos.z > cz + rz ? "南" : pos.z < cz - rz ? "北" : "";
    if (ew || ns) dirPart = `${ew}${ns}侧`;
  }
  return floorPart ? `${floorPart} · ${dirPart}` : dirPart;
}

export interface DarkSpotCluster {
  readonly key: string;
  readonly locationLabel: string;
  readonly skyExposed: boolean;
  readonly inBuiltArea: boolean;
  readonly count: number;
  readonly center: Vec3;
  readonly bounds: Bounds3;
  readonly points: readonly Vec3[];
}

/** Clusters nearby dark-spot samples into intuitive floor × quadrant cards instead of dumping raw coordinates! */
export function clusterDarkSpots(
  samples: readonly { readonly x: number; readonly y: number; readonly z: number; readonly skyExposed: boolean; readonly inBuiltArea: boolean }[],
  stories: readonly HabitableStory[],
  builtBounds?: Bounds3,
): readonly DarkSpotCluster[] {
  const buckets = new Map<
    string,
    {
      locationLabel: string;
      skyExposed: boolean;
      inBuiltArea: boolean;
      points: Vec3[];
      minX: number; minY: number; minZ: number;
      maxX: number; maxY: number; maxZ: number;
    }
  >();

  for (const s of samples) {
    const loc = formatSpatialLocation(s, stories, builtBounds);
    const key = `${s.inBuiltArea ? "in" : "out"}|${s.skyExposed ? "sky" : "enc"}|${loc}`;
    let b = buckets.get(key);
    if (!b) {
      b = {
        locationLabel: loc,
        skyExposed: s.skyExposed,
        inBuiltArea: s.inBuiltArea,
        points: [],
        minX: s.x, minY: s.y, minZ: s.z,
        maxX: s.x, maxY: s.y, maxZ: s.z,
      };
      buckets.set(key, b);
    }
    b.points.push({ x: s.x, y: s.y, z: s.z });
    if (s.x < b.minX) b.minX = s.x; if (s.x > b.maxX) b.maxX = s.x;
    if (s.y < b.minY) b.minY = s.y; if (s.y > b.maxY) b.maxY = s.y;
    if (s.z < b.minZ) b.minZ = s.z; if (s.z > b.maxZ) b.maxZ = s.z;
  }

  return [...buckets.entries()]
    .map(([key, b]) => {
      const mid = b.points[Math.floor(b.points.length / 2)]!;
      return {
        key,
        locationLabel: b.locationLabel,
        skyExposed: b.skyExposed,
        inBuiltArea: b.inBuiltArea,
        count: b.points.length,
        center: mid,
        bounds: {
          min: { x: b.minX, y: b.minY, z: b.minZ },
          max: { x: b.maxX, y: b.maxY, z: b.maxZ },
        },
        points: b.points,
      };
    })
    .sort((a, b) => {
      // Built enclosed first, then built night-only, then underground
      if (a.inBuiltArea !== b.inBuiltArea) return a.inBuiltArea ? -1 : 1;
      if (a.skyExposed !== b.skyExposed) return a.skyExposed ? 1 : -1;
      return b.count - a.count;
    });
}

const GROUP_PART_WORDS: Readonly<Record<string, string>> = {
  facade: "外立面",
  facades: "外立面",
  exterior: "外观",
  shell: "外壳",
  wall: "墙体",
  walls: "墙体",
  roof: "屋顶",
  roofs: "屋顶",
  gable: "山墙",
  attic: "阁楼",
  balcony: "阳台",
  balconies: "阳台",
  terrace: "露台",
  patio: "庭院平台",
  interior: "室内",
  floor: "地板",
  plaza: "广场",
  plinth: "台基",
  site: "场地",
  yard: "庭院",
  courtyard: "中庭",
  garden: "花园",
  hedge: "绿篱",
  hedges: "绿篱",
  landscape: "景观",
  lighting: "照明",
  lights: "照明",
  lantern: "灯饰",
  lanterns: "灯饰",
  lamp: "路灯",
  tower: "塔楼",
  towers: "塔楼",
  pillar: "立柱",
  pillars: "立柱",
  arch: "拱门",
  archway: "拱廊",
  awning: "雨棚",
  bridge: "连廊",
  viaduct: "高架桥",
  rail: "铁路",
  track: "轨道",
  station: "车站",
  hilltop: "山顶",
  lodge: "木屋",
  cabin: "小屋",
  path: "步道",
  paths: "步道",
  road: "道路",
  feature: "小品",
  features: "小品",
  fountain: "喷泉",
  stairs: "楼梯",
  entrance: "入口",
  gate: "门楼",
  porch: "门廊",
  window: "窗户",
  windows: "窗户",
  skylight: "天窗",
  deck: "露台甲板",
  trim: "线脚",
  detail: "细节",
  details: "细节",
  misc: "杂项",
  cleanup: "清理",
  terrain: "地形",
  dock: "码头",
  dome: "穹顶",
  core: "核心",
  beacon: "信标",
  storage: "储物",
  farm: "农场",
  water: "水景",
  basement: "地下室",
  chimney: "烟囱",
  sign: "标识",
  reclad: "换材",
  accent: "点缀",
  frame: "框架",
  framing: "框架",
  auto: "自动",
  penthouse: "顶层阁楼",
  buttress: "扶壁",
  buttresses: "扶壁",
  suite: "套房",
  suites: "套房",
  parapet: "女儿墙",
  parapets: "女儿墙",
  atrium: "中庭",
  lobby: "大堂",
  canopy: "雨棚",
  cornice: "檐口",
  spire: "尖顶",
  dormer: "老虎窗",
  crown: "顶冠",
  crowns: "顶冠",
  sky: "空中",
  gardens: "花园",
  park: "公园",
  parks: "公园",
  diagonal: "斜向",
  cantilever: "悬挑",
  cantilevers: "悬挑",
  canopies: "雨棚",
  pocket: "口袋",
  commercial: "商业",
  office: "办公",
  offices: "办公",
  podium: "裙楼",
  podiums: "裙楼",
  street: "街道",
  streets: "街道",
  walkway: "连廊",
  walkways: "连廊",
  pavilion: "凉亭",
  pavilions: "凉亭",
  pergola: "花架",
  planter: "花坛",
  planters: "花坛",
  seating: "座椅",
  benches: "长椅",
  trees: "树木",
  foliage: "绿植",
  greenhouse: "温室",
  wing: "侧翼",
  wings: "侧翼",
  hall: "大厅",
  foyer: "门厅",
  corridor: "走廊",
  corridors: "走廊",
  stairwell: "楼梯间",
  room: "房间",
  rooms: "房间",
  column: "柱廊",
  columns: "柱廊",
  colonnade: "柱廊",
  arcade: "拱廊",
  portico: "门廊",
  cladding: "饰面",
  glazing: "玻璃幕墙",
  mullion: "窗框",
  mullions: "窗框",
  louver: "百叶",
  louvers: "百叶",
  banner: "旗帜",
  banners: "旗帜",
  turret: "角楼",
  turrets: "角楼",
  base: "基座",
  upper: "上层",
  lower: "下层",
  mid: "中层",
  middle: "中层",
  main: "主",
  north: "北",
  south: "南",
  east: "东",
  west: "西",
  central: "中心",
  center: "中心",
  outer: "外圈",
  inner: "内圈",
  front: "前",
  back: "后",
  rear: "后",
  top: "顶",
  bottom: "底",
};

/** Produces a concise human-friendly label for technical `groupId` paths (keeping raw ID in Tooltip). */
export function formatGroupLabel(groupId: string): string {
  if (/[\u4e00-\u9fa5]/.test(groupId)) return groupId;
  const segments = groupId.split("/").filter(Boolean);
  const translated: string[] = [];
  for (const seg of segments) {
    const clusterMatch = /^c(\d+)$/i.exec(seg);
    if (clusterMatch) {
      translated.push(`主建筑 ${clusterMatch[1]}`);
      continue;
    }
    const tokens = seg.split(/[_-]+/).filter((w) => w && w !== "and" && w !== "the");
    const mapped = tokens.map((w) => GROUP_PART_WORDS[w.toLowerCase()] ?? w);
    const deduped = mapped.filter((w, idx) => idx === 0 || mapped[idx - 1] !== w);
    const joined = deduped.join("·");
    if (joined) translated.push(joined);
  }
  return translated.length > 0 ? translated.join(" / ") : groupId;
}

const HOST_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  agy: "Antigravity",
  "claude-code": "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  pi: "PI",
  dsh: "DeepSeek",
};

export function formatHostName(host: string): string {
  return HOST_DISPLAY_NAMES[host] ?? host;
}

export function formatActorLabel(actor?: string): string {
  if (!actor) return "未知来源";
  if (actor === "webui") return "工作台";
  if (actor === "cli") return "命令行";
  if (actor.startsWith("mcp:")) {
    const h = actor.slice(4);
    return HOST_DISPLAY_NAMES[h] ?? h;
  }
  return HOST_DISPLAY_NAMES[actor] ?? actor;
}

export function formatStoryLabel(story: HabitableStory, index: number): string {
  const numMatch = /(\d+)$/.exec(story.storyId);
  const floorNo = numMatch ? Number(numMatch[1]) : index + 1;
  const topY = Math.max(story.yFloor, story.ceilingY - 1);
  const tagMap: Record<string, string> = {
    skylight_deck: "天窗层",
    rooftop: "屋顶层",
    basement: "地下层",
  };
  const tag = story.floorTag ? `·${tagMap[story.floorTag] ?? story.floorTag}` : "";
  return `${floorNo} 层${tag} (${story.yFloor}~${topY})`;
}

export function formatRuleNote(note?: string): string {
  if (!note) return "";
  if (/^Registered by plan\s+[a-zA-Z0-9_-]+$/i.test(note.trim())) {
    return "由 AI 改建方案自动登记的保护区（防止误改关键部位）";
  }
  return note;
}

export function isAiRegisteredRule(note?: string): boolean {
  return Boolean(note && /^Registered by plan\s+[a-zA-Z0-9_-]+$/i.test(note.trim()));
}

export function formatToolAction(tool: "axe_strip" | "honeycomb_wax" | "shovel_path"): string {
  if (tool === "axe_strip") return "斧头去皮";
  if (tool === "honeycomb_wax") return "蜜脾涂蜡";
  return "铁锹铺径";
}
