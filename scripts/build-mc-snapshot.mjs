#!/usr/bin/env node
/**
 * Generalized offline MC Java version snapshot generator for Renoblock (Decision 1A + D2).
 * Sources (both MIT / clean metadata — ZERO Mojang assets or jar redistribution):
 *   1. misode/mcmeta (<version>-summary) — exact block registry & valid property value domains + item registry
 *   2. net.minestom:data:<minestomVersion> (Maven Central, MIT) — per-state redstoneConductor,
 *      lightEmission, lightBlock, occludes, solid, flammable, liquid, shape, collisionShape, pushReaction
 *
 * Usage:
 *   node scripts/build-mc-snapshot.mjs --version 26.2 --minestom 26.2-rv3 --dv 4903
 *   node scripts/build-mc-snapshot.mjs --version 1.21.11 --minestom 1.21.11-rv2 --dv 4671
 */
import fs from "node:fs";
import path from "node:path";
import { unzipSync } from "fflate";

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        out[key] = next;
        i++;
      } else {
        out[key] = "true";
      }
    }
  }
  return out;
}

const args = parseCliArgs(process.argv.slice(2));
const VERSION_ID = args.version;
const MINESTOM_VER = args.minestom;
const EXPECTED_DV = Number(args.dv);

if (!VERSION_ID || !MINESTOM_VER || !Number.isInteger(EXPECTED_DV) || EXPECTED_DV <= 0) {
  console.error("Usage: node scripts/build-mc-snapshot.mjs --version <id> --minestom <ver> --dv <dataVersion>");
  process.exit(1);
}

const ROOT = path.resolve(import.meta.dirname, "..");
const OUT_DIR = path.join(ROOT, "data", `mc-${VERSION_ID}`);
const MCMETA_BLOCKS_URL = `https://raw.githubusercontent.com/misode/mcmeta/${VERSION_ID}-summary/blocks/data.min.json`;
const MCMETA_REGISTRIES_URL = `https://raw.githubusercontent.com/misode/mcmeta/${VERSION_ID}-summary/registries/data.min.json`;
const MINESTOM_JAR_URL = `https://repo1.maven.org/maven2/net/minestom/data/${MINESTOM_VER}/data-${MINESTOM_VER}.jar`;

const AABB_RE = /AABB\[([-\d.]+),\s*([-\d.]+),\s*([-\d.]+)\]\s*->\s*\[([-\d.]+),\s*([-\d.]+),\s*([-\d.]+)\]/g;

function parseAABBs(shapeStr) {
  if (!shapeStr || typeof shapeStr !== "string") return [];
  const boxes = [];
  for (const m of shapeStr.matchAll(AABB_RE)) {
    boxes.push([+m[1], +m[2], +m[3], +m[4], +m[5], +m[6]]);
  }
  return boxes;
}

function coversUnitSquare(rects) {
  if (rects.length === 0) return false;
  for (const [u0, v0, u1, v1] of rects) {
    if (u0 <= 1e-4 && v0 <= 1e-4 && u1 >= 1 - 1e-4 && v1 >= 1 - 1e-4) return true;
  }
  const us = [...new Set([0, 1, ...rects.flatMap(([u0, , u1]) => [Math.max(0, Math.min(1, u0)), Math.max(0, Math.min(1, u1))])])].sort((a, b) => a - b);
  const vs = [...new Set([0, 1, ...rects.flatMap(([, v0, , v1]) => [Math.max(0, Math.min(1, v0)), Math.max(0, Math.min(1, v1))])])].sort((a, b) => a - b);
  for (let i = 0; i < us.length - 1; i++) {
    const uc = (us[i] + us[i + 1]) / 2;
    if (us[i + 1] - us[i] < 1e-5) continue;
    for (let j = 0; j < vs.length - 1; j++) {
      const vc = (vs[j] + vs[j + 1]) / 2;
      if (vs[j + 1] - vs[j] < 1e-5) continue;
      const covered = rects.some(([u0, v0, u1, v1]) => uc >= u0 - 1e-5 && uc <= u1 + 1e-5 && vc >= v0 - 1e-5 && vc <= v1 + 1e-5);
      if (!covered) return false;
    }
  }
  return true;
}

function faceSturdiness(shapeStr) {
  const boxes = parseAABBs(shapeStr);
  const topRects = boxes.filter((b) => b[4] >= 1 - 1e-4 && b[4] - b[1] > 1e-4).map((b) => [b[0], b[2], b[3], b[5]]);
  const downRects = boxes.filter((b) => b[1] <= 1e-4 && b[4] - b[1] > 1e-4).map((b) => [b[0], b[2], b[3], b[5]]);
  const northRects = boxes.filter((b) => b[2] <= 1e-4 && b[5] - b[2] > 1e-4).map((b) => [b[0], b[1], b[3], b[4]]);
  const southRects = boxes.filter((b) => b[5] >= 1 - 1e-4 && b[5] - b[2] > 1e-4).map((b) => [b[0], b[1], b[3], b[4]]);
  const westRects = boxes.filter((b) => b[0] <= 1e-4 && b[3] - b[0] > 1e-4).map((b) => [b[2], b[1], b[5], b[4]]);
  const eastRects = boxes.filter((b) => b[3] >= 1 - 1e-4 && b[3] - b[0] > 1e-4).map((b) => [b[2], b[1], b[5], b[4]]);
  return {
    up: coversUnitSquare(topRects),
    down: coversUnitSquare(downRects),
    side: coversUnitSquare(northRects) || coversUnitSquare(southRects) || coversUnitSquare(westRects) || coversUnitSquare(eastRects),
  };
}

const NEVER_ZOMBIE_SPAWN = new Set([
  "minecraft:bedrock",
  "minecraft:barrier",
  "minecraft:glass",
  "minecraft:tinted_glass",
  "minecraft:ice",
  "minecraft:spawner",
  "minecraft:trial_spawner",
  "minecraft:vault",
  "minecraft:scaffolding",
  "minecraft:magma_block",
  "minecraft:tnt",
  "minecraft:beacon",
  "minecraft:redstone_lamp",
  "minecraft:copper_bulb",
  "minecraft:exposed_copper_bulb",
  "minecraft:weathered_copper_bulb",
  "minecraft:oxidized_copper_bulb",
  "minecraft:waxed_copper_bulb",
  "minecraft:waxed_exposed_copper_bulb",
  "minecraft:waxed_weathered_copper_bulb",
  "minecraft:waxed_oxidized_copper_bulb",
]);

function isNeverZombieSpawn(blockId) {
  if (NEVER_ZOMBIE_SPAWN.has(blockId)) return true;
  if (blockId.endsWith("_stained_glass")) return true;
  if (blockId.endsWith("_leaves")) return true;
  if (blockId.includes("copper_grate")) return true;
  if (blockId.endsWith("_trapdoor")) return true;
  return false;
}

const CREATIVE_ONLY = new Set([
  "minecraft:bedrock",
  "minecraft:barrier",
  "minecraft:command_block",
  "minecraft:chain_command_block",
  "minecraft:repeating_command_block",
  "minecraft:structure_block",
  "minecraft:structure_void",
  "minecraft:jigsaw",
  "minecraft:light",
  "minecraft:spawner",
  "minecraft:trial_spawner",
  "minecraft:vault",
  "minecraft:reinforced_deepslate",
  "minecraft:end_portal_frame",
  "minecraft:end_portal",
  "minecraft:end_gateway",
  "minecraft:nether_portal",
  "minecraft:petrified_oak_slab",
  "minecraft:budding_amethyst",
  "minecraft:frogspawn",
  "minecraft:test_block",
  "minecraft:test_instance_block",
]);

const CONTEXTUAL_SURVIVAL = new Set([
  "minecraft:farmland",
  "minecraft:dirt_path",
  "minecraft:water",
  "minecraft:lava",
  "minecraft:bubble_column",
  "minecraft:piston_head",
  "minecraft:moving_piston",
  "minecraft:fire",
  "minecraft:soul_fire",
  "minecraft:frosted_ice",
  "minecraft:powder_snow",
  "minecraft:water_cauldron",
  "minecraft:lava_cauldron",
  "minecraft:powder_snow_cauldron",
  "minecraft:potted_oak_sapling",
]);

const EXPENSIVE_SURVIVAL = new Set([
  "minecraft:netherite_block",
  "minecraft:ancient_debris",
  "minecraft:beacon",
  "minecraft:dragon_egg",
  "minecraft:dragon_head",
  "minecraft:dragon_wall_head",
  "minecraft:heavy_core",
  "minecraft:emerald_block",
  "minecraft:diamond_block",
  "minecraft:sponge",
  "minecraft:wet_sponge",
  "minecraft:conduit",
  "minecraft:enchanting_table",
  "minecraft:ender_chest",
  "minecraft:crying_obsidian",
  "minecraft:respawn_anchor",
  "minecraft:wither_skeleton_skull",
  "minecraft:wither_skeleton_wall_skull",
  "minecraft:sea_lantern",
  "minecraft:ochre_froglight",
  "minecraft:verdant_froglight",
  "minecraft:pearlescent_froglight",
  "minecraft:gilded_blackstone",
  "minecraft:sculk_catalyst",
  "minecraft:sculk_shrieker",
  "minecraft:calibrated_sculk_sensor",
]);

function classifySurvivalBlock(blockId, correspondingItem) {
  if (CREATIVE_ONLY.has(blockId) || blockId.startsWith("minecraft:infested_")) return "C_CREATIVE_ONLY";
  if (CONTEXTUAL_SURVIVAL.has(blockId) || blockId.startsWith("minecraft:potted_") || blockId.includes("_wall_") || blockId.endsWith("_plant") || blockId.endsWith("_cake")) {
    return "D_CONTEXTUAL";
  }
  if (EXPENSIVE_SURVIVAL.has(blockId) || blockId.endsWith("shulker_box")) return "B_EXPENSIVE";
  if (!correspondingItem && blockId !== "minecraft:air" && blockId !== "minecraft:cave_air" && blockId !== "minecraft:void_air") {
    return "D_CONTEXTUAL";
  }
  return "A_NORMAL";
}

function classifyItemBucket(itemId) {
  const id = itemId.replace(/^minecraft:/, "");
  if (/(diamond|emerald|netherite|gold_ingot|gold_block|ancient_debris|nether_star|beacon|totem|elytra|shulker_shell|heavy_core|heart_of_the_sea|amethyst|echo_shard|enchanted_book)/.test(id)) return "valuables";
  if (/(redstone|repeater|comparator|piston|observer|hopper|dropper|dispenser|crafter|lever|button|pressure_plate|rail|target|sculk_sensor|copper_bulb|daylight_detector|tripwire|minecart|slime_block|honey_block)/.test(id)) return "redstone_tech";
  if (/(sword|pickaxe|axe|shovel|hoe|bow|crossbow|arrow|trident|mace|shield|helmet|chestplate|leggings|boots|spear|shears|flint_and_steel|fishing_rod|spyglass|brush|saddle|harness)/.test(id)) return "gear_combat";
  if (/(wheat|seed|carrot|potato|beetroot|melon|pumpkin|sugar_cane|bamboo|cactus|apple|bread|beef|porkchop|mutton|chicken|cod|salmon|stew|soup|pie|cake|cookie|berry|milk|egg|honey|kelp|bone_meal|hay_block|composter|nether_wart|cocoa|chorus_fruit|golden_carrot)/.test(id)) return "farming_food";
  if (/(log|wood|plank|sapling|leaves|vine|moss|grass|flower|tulip|orchid|poppy|dandelion|rose|azalea|fern|lily|mushroom|stem|hyphae|mangrove_roots|stick|charcoal)/.test(id)) return "wood_organic";
  if (/(cobblestone|stone|deepslate|granite|diorite|andesite|tuff|calcite|gravel|sand|dirt|netherrack|basalt|blackstone|end_stone|coal|raw_iron|raw_copper|raw_gold|iron_ingot|copper_ingot|flint|clay_ball|lapis|quartz|obsidian|ore)/.test(id)) return "mining_bulk";
  if (/(brick|concrete|terracotta|glass|wool|carpet|stairs|slab|wall|fence|door|trapdoor|lantern|torch|copper|iron_bars|iron_chain|pillar|chiseled|polished|smooth|cut_|tile|prismarine|purpur|sandstone|mud|bookshelf|shelf|bed|chest|barrel|furnace|sign|banner|candle)/.test(id)) return "building_mats";
  return "misc";
}

function canonicalStateKey(rawStateKey) {
  if (!rawStateKey || rawStateKey === "[]") return "";
  const inner = rawStateKey.startsWith("[") && rawStateKey.endsWith("]") ? rawStateKey.slice(1, -1) : rawStateKey;
  if (!inner) return "";
  return inner.split(",").sort().join(",");
}

function buildPredicate(blockId, merged, correspondingItem) {
  const isAir = blockId === "minecraft:air" || blockId === "minecraft:cave_air" || blockId === "minecraft:void_air";
  const isFluid = Boolean(merged.liquid);
  const supportShapeStr = merged.shape || merged.collisionShape || "";
  const sturdy = isAir || isFluid ? { up: false, down: false, side: false } : faceSturdiness(supportShapeStr);
  const lightEmission = Number(merged.lightEmission ?? 0);
  const lightBlock = Number(merged.lightBlock ?? (isAir ? 0 : merged.occludes ? 15 : 0));
  const isRedstoneConductor = Boolean(merged.redstoneConductor ?? false);
  const isValidSpawn = !isAir && !isFluid && sturdy.up && lightEmission < 14 && !isNeverZombieSpawn(blockId);
  return {
    isAir,
    isFluid,
    isRedstoneConductor,
    isValidSpawn,
    isFaceSturdyUp: sturdy.up,
    isFaceSturdyDown: sturdy.down,
    isFaceSturdySide: sturdy.side,
    lightEmission,
    lightBlock,
    occludes: Boolean(merged.occludes ?? false),
    flammable: Boolean(merged.flammable ?? false),
    survivalClass: classifySurvivalBlock(blockId, correspondingItem),
  };
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  console.log(`Fetching misode/mcmeta@${VERSION_ID}-summary & net.minestom:data:${MINESTOM_VER}...`);
  const [mcBlocksRes, mcRegsRes, minestomRes] = await Promise.all([
    fetch(MCMETA_BLOCKS_URL),
    fetch(MCMETA_REGISTRIES_URL),
    fetch(MINESTOM_JAR_URL),
  ]);
  if (!mcBlocksRes.ok) throw new Error(`mcmeta blocks HTTP ${mcBlocksRes.status}`);
  if (!mcRegsRes.ok) throw new Error(`mcmeta registries HTTP ${mcRegsRes.status}`);
  if (!minestomRes.ok) throw new Error(`minestom jar HTTP ${minestomRes.status}`);

  const mcBlocksRaw = await mcBlocksRes.json();
  const mcRegsRaw = await mcRegsRes.json();
  const jarEntries = unzipSync(new Uint8Array(await minestomRes.arrayBuffer()));
  const rawConstants = jarEntries["constants.json"] ?? jarEntries["net/minestom/data/constants.json"];
  const rawBlocks = jarEntries["block.json"] ?? jarEntries["net/minestom/data/block.json"];
  if (!rawConstants || !rawBlocks) {
    throw new Error(`Could not locate constants.json / block.json inside data-${MINESTOM_VER}.jar`);
  }
  const constants = JSON.parse(new TextDecoder().decode(rawConstants));
  const minestomBlocks = JSON.parse(new TextDecoder().decode(rawBlocks));

  if (constants.world !== EXPECTED_DV || constants.name !== VERSION_ID) {
    throw new Error(`Unexpected Minestom constants: got ${JSON.stringify(constants)}, expected name=${VERSION_ID}, world=${EXPECTED_DV}`);
  }

  // 1. blocks-whitelist.json
  const whitelistBlocks = {};
  for (const shortId of Object.keys(mcBlocksRaw).sort()) {
    const [props, defaults] = mcBlocksRaw[shortId];
    const fullId = shortId.includes(":") ? shortId : `minecraft:${shortId}`;
    whitelistBlocks[fullId] = { properties: props, defaultProperties: defaults };
  }
  const whitelistPayload = {
    schemaVer: 1,
    versionId: constants.name,
    dataVersion: constants.world,
    source: `misode/mcmeta@${VERSION_ID}-summary`,
    blockCount: Object.keys(whitelistBlocks).length,
    blocks: whitelistBlocks,
  };
  fs.writeFileSync(path.join(OUT_DIR, "blocks-whitelist.json"), JSON.stringify(whitelistPayload));

  // 2. blocks-physics.json
  const predicateList = [];
  const predicateIndexMap = new Map();
  const internPred = (pred) => {
    const key = JSON.stringify(pred);
    let idx = predicateIndexMap.get(key);
    if (idx === undefined) {
      idx = predicateList.length;
      predicateList.push(pred);
      predicateIndexMap.set(key, idx);
    }
    return idx;
  };

  const physicsBlocks = {};
  let ruleCount = 0;
  for (const fullId of Object.keys(whitelistBlocks)) {
    const mEntry = minestomBlocks[fullId];
    if (!mEntry) throw new Error(`Missing Minestom physics entry for ${fullId}`);
    const basePredIdx = internPred(buildPredicate(fullId, mEntry, mEntry.correspondingItem));
    const states = mEntry.states ?? {};
    const parsedStates = [];
    for (const [rawStateKey, stateDelta] of Object.entries(states)) {
      const merged = { ...mEntry, ...stateDelta };
      const predIdx = internPred(buildPredicate(fullId, merged, mEntry.correspondingItem));
      const propObj = {};
      const key = canonicalStateKey(rawStateKey);
      if (key) {
        for (const pair of key.split(",")) {
          const eq = pair.indexOf("=");
          propObj[pair.slice(0, eq)] = pair.slice(eq + 1);
        }
      }
      parsedStates.push({ props: propObj, predIdx });
    }
    const allPropNames = Object.keys(whitelistBlocks[fullId].properties).sort();
    const varyingProps = [];
    for (const pName of allPropNames) {
      const byRest = new Map();
      let varies = false;
      for (const st of parsedStates) {
        const restKey = allPropNames.filter((k) => k !== pName).map((k) => `${k}=${st.props[k] ?? ""}`).join(",");
        const prev = byRest.get(restKey);
        if (prev === undefined) byRest.set(restKey, st.predIdx);
        else if (prev !== st.predIdx) { varies = true; break; }
      }
      if (varies) varyingProps.push(pName);
    }
    if (varyingProps.length === 0) {
      const uniformIdx = parsedStates.length > 0 ? parsedStates[0].predIdx : basePredIdx;
      physicsBlocks[fullId] = { base: uniformIdx };
    } else {
      const overrides = {};
      for (const st of parsedStates) {
        const k = varyingProps.map((p) => `${p}=${st.props[p] ?? ""}`).join(",");
        if (st.predIdx !== basePredIdx && overrides[k] === undefined) {
          overrides[k] = st.predIdx;
          ruleCount++;
        }
      }
      physicsBlocks[fullId] = Object.keys(overrides).length > 0
        ? { base: basePredIdx, keys: varyingProps, overrides }
        : { base: basePredIdx };
    }
  }
  const physicsPayload = {
    schemaVer: 2,
    versionId: constants.name,
    dataVersion: constants.world,
    source: `net.minestom:data:${MINESTOM_VER} + misode/mcmeta@${VERSION_ID}-summary (Decision 1A)`,
    blockCount: Object.keys(physicsBlocks).length,
    uniquePredicates: predicateList.length,
    stateOverrideCount: ruleCount,
    predicates: predicateList,
    blocks: physicsBlocks,
  };
  fs.writeFileSync(path.join(OUT_DIR, "blocks-physics.json"), JSON.stringify(physicsPayload));

  // 3. item-categories.json
  const itemsList = mcRegsRaw.item ?? [];
  const itemBuckets = {};
  for (const shortId of [...itemsList].sort()) {
    const fullId = shortId.includes(":") ? shortId : `minecraft:${shortId}`;
    itemBuckets[fullId] = classifyItemBucket(fullId);
  }
  const itemsPayload = {
    schemaVer: 1,
    versionId: constants.name,
    dataVersion: constants.world,
    source: `misode/mcmeta@${VERSION_ID}-summary registries/item`,
    itemCount: Object.keys(itemBuckets).length,
    items: itemBuckets,
  };
  fs.writeFileSync(path.join(OUT_DIR, "item-categories.json"), JSON.stringify(itemsPayload));

  console.log(`Generated data/mc-${VERSION_ID}/ snapshots:`);
  console.log(`  blocks-whitelist.json: ${whitelistPayload.blockCount} blocks (${(fs.statSync(path.join(OUT_DIR, "blocks-whitelist.json")).size / 1024).toFixed(1)} KB)`);
  console.log(`  blocks-physics.json:   ${physicsPayload.blockCount} blocks, ${predicateList.length} unique predicates, ${ruleCount} factored rules (${(fs.statSync(path.join(OUT_DIR, "blocks-physics.json")).size / 1024).toFixed(1)} KB)`);
  console.log(`  item-categories.json:  ${itemsPayload.itemCount} items (${(fs.statSync(path.join(OUT_DIR, "item-categories.json")).size / 1024).toFixed(1)} KB)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
