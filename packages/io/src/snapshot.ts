import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MC_1_21_11_VERSION_CONTEXT,
  type BlockPhysicsPredicate,
  type BlockStateSpec,
  type ItemCategoryBucket,
  type VersionContext,
} from "@renoblock/contracts";

export interface BlockWhitelistEntry {
  readonly properties: Readonly<Record<string, readonly string[]>>;
  readonly defaultProperties: Readonly<Record<string, string>>;
}

interface RawWhitelistFile {
  readonly versionId: string;
  readonly dataVersion: number;
  readonly blocks: Readonly<Record<string, BlockWhitelistEntry>>;
}

interface RawPhysicsBlockEntry {
  readonly base: number;
  readonly keys?: readonly string[];
  readonly overrides?: Readonly<Record<string, number>>;
}

interface RawPhysicsFile {
  readonly versionId: string;
  readonly dataVersion: number;
  readonly predicates: readonly BlockPhysicsPredicate[];
  readonly blocks: Readonly<Record<string, RawPhysicsBlockEntry>>;
}

interface RawItemCategoriesFile {
  readonly versionId: string;
  readonly dataVersion: number;
  readonly items: Readonly<Record<string, ItemCategoryBucket>>;
}

export interface McVersionSnapshot {
  readonly versionId: string;
  readonly dataVersion: number;
  readonly blocks: Readonly<Record<string, BlockWhitelistEntry>>;
  readonly predicates: readonly BlockPhysicsPredicate[];
  readonly physicsByBlock: Readonly<Record<string, RawPhysicsBlockEntry>>;
  readonly itemCategories: Readonly<Record<string, ItemCategoryBucket>>;
}

const UNKNOWN_MOD_PREDICATE: BlockPhysicsPredicate = {
  isAir: false,
  isFluid: false,
  isRedstoneConductor: true, // Conservative for mod/unknown blocks
  isValidSpawn: false,
  isFaceSturdyUp: true,
  isFaceSturdyDown: true,
  isFaceSturdySide: true,
  lightEmission: 0,
  lightBlock: 15,
  occludes: true,
  flammable: false,
  survivalClass: "D_CONTEXTUAL",
};

export const SUPPORTED_RENOVATION_DATA_VERSION = 4671;
export const SUPPORTED_RENOVATION_VERSION_ID = "1.21.11";

export function isSupportedRenovationDataVersion(dataVersion: number): boolean {
  return dataVersion === SUPPORTED_RENOVATION_DATA_VERSION;
}

export function getVersionContext(dataVersion: number): VersionContext {
  if (dataVersion === SUPPORTED_RENOVATION_DATA_VERSION) {
    return MC_1_21_11_VERSION_CONTEXT;
  }
  const normalizedDv = Number.isFinite(dataVersion) ? Math.trunc(dataVersion) : 0;
  return {
    edition: "java",
    versionId: `dv-${normalizedDv}`,
    dataVersion: normalizedDv,
    physicsSnapshotId: "unsupported",
    rulesVersion: MC_1_21_11_VERSION_CONTEXT.rulesVersion,
    capabilities: {
      identify: normalizedDv > 0,
      readOnly: true,
      sameVersionEdit: false,
      render: false,
      blueprintExport: false,
      worldWriteBack: false,
      liveActionVerify: false,
    },
  };
}

export function assertSupportedRenovationVersion(dataVersion: number, context = "renovation"): void {
  if (!isSupportedRenovationDataVersion(dataVersion)) {
    throw new Error(
      `Unsupported Minecraft DataVersion ${dataVersion} for ${context}. Verified renovation in v0.1a currently supports only Java ${SUPPORTED_RENOVATION_VERSION_ID} (DataVersion ${SUPPORTED_RENOVATION_DATA_VERSION}).`,
    );
  }
}

let cached12111: McVersionSnapshot | null = null;

function resolveDataDir(versionDirName: string): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../../data", versionDirName),
    path.resolve(here, "../../data", versionDirName),
    path.resolve(process.cwd(), "data", versionDirName),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "blocks-whitelist.json"))) return dir;
  }
  throw new Error(`Could not locate offline MC data snapshot directory: data/${versionDirName}`);
}

export function loadMc12111Snapshot(): McVersionSnapshot {
  if (cached12111) return cached12111;
  const dir = resolveDataDir("mc-1.21.11");
  const wl = JSON.parse(fs.readFileSync(path.join(dir, "blocks-whitelist.json"), "utf8")) as RawWhitelistFile;
  const ph = JSON.parse(fs.readFileSync(path.join(dir, "blocks-physics.json"), "utf8")) as RawPhysicsFile;
  const ic = JSON.parse(fs.readFileSync(path.join(dir, "item-categories.json"), "utf8")) as RawItemCategoriesFile;
  cached12111 = {
    versionId: wl.versionId,
    dataVersion: wl.dataVersion,
    blocks: wl.blocks,
    predicates: ph.predicates,
    physicsByBlock: ph.blocks,
    itemCategories: ic.items,
  };
  return cached12111;
}

export function isCanonicalAirBlockId(blockId: string): boolean {
  const fullId = blockId.includes(":") ? blockId : `minecraft:${blockId}`;
  return (
    fullId === "minecraft:air" ||
    fullId === "minecraft:cave_air" ||
    fullId === "minecraft:void_air"
  );
}

export function isValidBlockState(snapshot: McVersionSnapshot, spec: BlockStateSpec): boolean {
  const entry = snapshot.blocks[spec.blockId];
  if (!entry) return false;
  for (const [k, v] of Object.entries(spec.properties)) {
    const allowed = entry.properties[k];
    if (!allowed || !allowed.includes(v)) return false;
  }
  return true;
}

export function getBlockPhysics(snapshot: McVersionSnapshot, spec: BlockStateSpec): BlockPhysicsPredicate {
  const entry = snapshot.physicsByBlock[spec.blockId];
  if (!entry) return UNKNOWN_MOD_PREDICATE;
  if (entry.keys && entry.overrides) {
    const wlDefaults = snapshot.blocks[spec.blockId]?.defaultProperties ?? {};
    const lookupKey = entry.keys.map((k) => `${k}=${spec.properties[k] ?? wlDefaults[k] ?? ""}`).join(",");
    const overrideIdx = entry.overrides[lookupKey];
    if (overrideIdx !== undefined) return snapshot.predicates[overrideIdx]!;
  }
  return snapshot.predicates[entry.base]!;
}

export function classifyItem(snapshot: McVersionSnapshot, itemId: string): ItemCategoryBucket {
  const fullId = itemId.includes(":") ? itemId : `minecraft:${itemId}`;
  return snapshot.itemCategories[fullId] ?? "misc";
}
