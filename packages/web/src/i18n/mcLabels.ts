import type { HabitableStory } from "@renoblock/contracts";

/**
 * Player-friendly Chinese translations for Renoblock lock levels, lock reasons,
 * offline audit rule IDs/messages, group paths, external AI host labels, stories, and block IDs.
 */

export type LockTone = "red" | "orange" | "yellow" | "green" | "neutral";

export function formatLockLevel(level: string): {
  readonly label: string;
  readonly tone: LockTone;
  readonly hint: string;
} {
  switch (level) {
    case "RED":
      return { label: "红锁·禁改", tone: "red", hint: "红石核心/容器/实体直接依赖，禁止删除或改动" };
    case "ORANGE_RESKIN":
      return { label: "橙锁·仅换皮", tone: "orange", hint: "可原地换成同类实心方块，但禁止挖空或改非实心" };
    case "YELLOW":
      return { label: "黄锁·慎改", tone: "yellow", hint: "功能流体/生物围栏/缓冲区，仅限碰撞等价替换" };
    case "CUSTOM_STATE":
      return { label: "自定义态", tone: "neutral", hint: "保留原建筑含水或防腐树叶等刻意状态" };
    case "READONLY":
      return { label: "只读区", tone: "red", hint: "被用户锁定区域规则保护" };
    default:
      return { label: "绿灯·自由改", tone: "green", hint: "可自由增删与塑形" };
  }
}

export function formatLockReason(reason?: string): string {
  if (!reason) return "";
  if (reason.startsWith("redstone:")) {
    return `红石元件（${formatShortBlockId(reason.slice(9))}）`;
  }
  if (reason.startsWith("block_entity:")) {
    return `容器或功能方块（${formatShortBlockId(reason.slice(13))}）`;
  }
  if (reason.startsWith("entity:")) {
    return `实体附着保护（${formatShortBlockId(reason.slice(7))}）`;
  }
  if (reason.startsWith("fluid:")) {
    return `功能性流体（${formatShortBlockId(reason.slice(6))}）`;
  }
  if (reason.startsWith("mod_block:")) {
    return `模组自定义方块（${reason.slice(10)}）`;
  }
  if (reason.startsWith("villager_stall_")) {
    return "村民交易亭防逃逸/防窒息保护";
  }

  const EXACT: Readonly<Record<string, string>> = {
    painting_support_wall: "挂画背墙（仅可原地换实心皮）",
    item_frame_support_wall: "展示框背墙（仅可原地换实心皮）",
    wall_sign_support: "壁挂告示牌背墙（仅可原地换实心皮）",
    standing_sign_support: "立式告示牌底座（不可挖空）",
    chest_lid_clearance: "箱盖上方开盖空间（不可放不透明实心块）",
    shulker_open_clearance: "潜影盒开启空间（不可堵死）",
    enchanting_bookshelf: "附魔台有效书架环",
    nether_portal_frame: "下界传送门黑曜石框",
    farmland_crop: "耕地与农作物保护",
    farmland_headroom: "耕地上方生长空间",
    fluid_floor: "挡水/挡岩浆底板（仅可原位换实心皮）",
    fluid_retaining_wall: "防水/防岩浆围墙（仅可原位换实心皮）",
    fluid_wooden_door: "挡水木门（保持原朝向与开关状态）",
    water_stop_fixture: "挡水牌/按钮/栅栏门",
    ice_boatway_surface: "冰道高速航路表面",
    redstone_support_floor: "红石线路承托地板（仅可换实心导电块）",
    redstone_ceiling_anchor: "红石开关顶面附着块",
    redstone_wall_anchor: "红石火把/拉杆侧墙附着块",
    qc_zone: "活塞/发射器准连接（QC）敏感区",
    qc_neighbor: "红石机械邻接区",
    qc_upper_buffer: "活塞上方缓冲格",
    qc_stair_reskin: "红石邻接楼梯（仅限同形同向换皮）",
    piston_push_chain: "活塞推杆链路（不可改动）",
    piston_push_chain_movable: "活塞可推实心块（仅可换同类可推动方块）",
    piston_push_chain_stair: "活塞可推楼梯（仅限同形同向换皮）",
    piston_extension_clearance: "活塞伸出净空区",
    piston_immovable_stop: "活塞不可推动止挡块",
    slime_anti_stick_stop: "黏液块/蜂蜜块防粘止挡块",
    slime_adjacent_buffer: "黏液块/蜂蜜块邻接隔离区",
    sculk_wool_occlusion: "幽匿感测体隔音羊毛",
    mob_buffer: "生物围栏防逃逸边界",
    mob_floor: "生物站立承托地面",
    armor_stand_floor: "盔甲架底座支撑",
    custom_intentional_state: "保留原始含水或防枯叶状态",
    observer_watch_face: "侦测器正对监测面（严禁改动）",
    outside_base_bounds: "外扩新增区域（自由区）",
  };
  return EXACT[reason] ?? reason;
}

const AUDIT_RULE_TITLES: Readonly<Record<string, string>> = {
  FLOATING_26ADJ: "方块悬空（未可靠接地或仅搭在树叶上）",
  UNSUPPORTED_ATTACHMENT: "悬挂或贴墙饰品缺少依附面",
  CHEST_LID_BLOCKED: "箱盖被上方方块卡死无法打开",
  LAVA_FIRE_HAZARD: "岩浆或明火过近，存在引燃风险",
  VILLAGER_STALL_BREACH: "村民交易格防护破损或窒息风险",
  UNSEALED_PANE_DIAGONAL_GAP: "薄玻璃板 45° 转角存在漏缝",
  UNSKINNED_EXTERIOR_PATCH: "外墙局部保留了原始粗糙块",
  SPAWN_DARK_SPOT: "室内或屋面光照不足，可能刷怪",
  CLASS_C_CREATIVE_BLOCK: "误用了生存无法获取的创造方块",
  LEAF_WILL_DECAY: "新增树叶未设防枯萎属性",
  LOCK_VIOLATION: "试图修改受保护的红石或容器区",
  PASSABILITY_BLOCKED: "原有生活动线或门厅通行受阻",
  PALETTE_BANNED_BLOCK: "使用了禁用黑名单中的方块",
  ZONE_LOCKED_VIOLATION: "改动落入了用户锁定的禁改区域",
};

export function formatAuditRuleTitle(ruleId: string): string {
  return AUDIT_RULE_TITLES[ruleId] ?? ruleId;
}

export function extractAuditBlockHint(rawMessage: string): string {
  const m = /minecraft:[a-z0-9_]+/.exec(rawMessage);
  return m ? formatShortBlockId(m[0]) : "";
}

export function formatAuditMessage(ruleId: string, rawMessage: string): string {
  if (/[\u4e00-\u9fa5]/.test(rawMessage)) return rawMessage;
  const title = AUDIT_RULE_TITLES[ruleId];
  const block = extractAuditBlockHint(rawMessage);
  if (title) return block ? `${title}（${block}）` : title;
  return rawMessage;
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
  attic: "阁楼",
  balcony: "阳台",
  balconies: "阳台",
  interior: "室内",
  floor: "地板",
  plaza: "广场",
  plinth: "台基",
  site: "场地",
  yard: "庭院",
  courtyard: "中庭",
  garden: "花园",
  landscape: "景观",
  lighting: "照明",
  lights: "照明",
  lantern: "灯饰",
  lanterns: "灯饰",
  lamp: "路灯",
  tower: "塔楼",
  towers: "塔楼",
  bridge: "连廊",
  viaduct: "高架桥",
  rail: "铁路",
  station: "车站",
  hilltop: "山顶",
  lodge: "木屋",
  cabin: "小屋",
  path: "步道",
  paths: "步道",
  road: "道路",
  feature: "小品",
  features: "小品",
  stairs: "楼梯",
  entrance: "入口",
  gate: "门楼",
  porch: "门廊",
  window: "窗户",
  windows: "窗户",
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
};

/** Produces a concise human-friendly label for technical `groupId` paths (keeping raw ID in Tooltip). */
export function formatGroupLabel(groupId: string): string {
  if (/[\u4e00-\u9fa5]/.test(groupId)) return groupId;
  const segments = groupId.split("/").filter(Boolean);
  const translated: string[] = [];
  for (const seg of segments) {
    const clusterMatch = /^c(\d+)$/i.exec(seg);
    if (clusterMatch) {
      translated.push(`区${clusterMatch[1]}`);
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

export function formatShortBlockId(blockId: string | null | undefined): string {
  if (!blockId || blockId === "minecraft:air" || blockId === "minecraft:cave_air" || blockId === "minecraft:void_air") {
    return "空气";
  }
  return blockId.startsWith("minecraft:") ? blockId.slice("minecraft:".length) : blockId;
}

export function formatRuleNote(note?: string): string {
  if (!note) return "";
  if (/^Registered by plan\s+[a-zA-Z0-9_-]+$/i.test(note.trim())) {
    return "由 AI 改建方案自动登记保护";
  }
  return note;
}

export function formatToolAction(tool: "axe_strip" | "honeycomb_wax" | "shovel_path"): string {
  if (tool === "axe_strip") return "斧头去皮";
  if (tool === "honeycomb_wax") return "蜜脾涂蜡";
  return "铁锹铺径";
}
