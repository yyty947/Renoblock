import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MC_1_21_11_VERSION_CONTEXT,
  MC_26_2_VERSION_CONTEXT,
  type BlockPhysicsPredicate,
  type BlockStateSpec,
  type ItemCategoryBucket,
  type VersionCapabilityMatrix,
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
export const MC_26_2_DATA_VERSION = 4903;

/** Known Java Edition release DataVersions for honest read-only identification (no fake capability inheritance!). */
export const KNOWN_JAVA_DATA_VERSIONS: Readonly<Record<number, string>> = {
  2586: "1.16.5",
  2730: "1.17.1",
  2975: "1.18.2",
  3120: "1.19.2",
  3337: "1.19.4",
  3465: "1.20.1",
  3700: "1.20.4",
  3839: "1.20.6",
  3953: "1.21",
  3955: "1.21.1",
  4082: "1.21.3",
  4189: "1.21.4",
  4325: "1.21.5",
  4440: "1.21.8",
  4556: "1.21.10",
  4671: "1.21.11",
  4780: "26.1",
  4903: "26.2",
};

interface BundledSnapshotDescriptor {
  readonly dataVersion: number;
  readonly versionDirName: string;
  readonly context: VersionContext;
}

const BUNDLED_SNAPSHOTS: ReadonlyMap<number, BundledSnapshotDescriptor> = new Map([
  [4671, { dataVersion: 4671, versionDirName: "mc-1.21.11", context: MC_1_21_11_VERSION_CONTEXT }],
  [4903, { dataVersion: 4903, versionDirName: "mc-26.2", context: MC_26_2_VERSION_CONTEXT }],
]);

export function listBundledVersionContexts(): readonly VersionContext[] {
  return [...BUNDLED_SNAPSHOTS.values()].map((d) => d.context);
}

export function isSupportedRenovationDataVersion(dataVersion: number): boolean {
  return getVersionContext(dataVersion).capabilities.sameVersionEdit;
}

export function getVersionContext(dataVersion: number): VersionContext {
  const normalizedDv = Number.isFinite(dataVersion) ? Math.trunc(dataVersion) : 0;
  const bundled = BUNDLED_SNAPSHOTS.get(normalizedDv);
  if (bundled) return bundled.context;
  const knownVersionId = KNOWN_JAVA_DATA_VERSIONS[normalizedDv];
  return {
    edition: "java",
    versionId: knownVersionId ?? `dv-${normalizedDv}`,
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

export function assertVersionCapability(
  dataVersion: number,
  capability: keyof VersionCapabilityMatrix,
  context = "renovation",
): VersionContext {
  const vc = getVersionContext(dataVersion);
  if (!vc.capabilities[capability]) {
    const supported = listBundledVersionContexts()
      .filter((c) => c.capabilities[capability])
      .map((c) => `${c.versionId} (dv=${c.dataVersion})`)
      .join(", ");
    throw new Error(
      `CAPABILITY_UNSUPPORTED:${capability}: Minecraft ${vc.versionId} (DataVersion ${vc.dataVersion}) does not support "${capability}" for ${context}. Currently verified versions for "${capability}": [${supported || "none"}].`,
    );
  }
  return vc;
}

export function assertSupportedRenovationVersion(dataVersion: number, context = "renovation"): void {
  if (!isSupportedRenovationDataVersion(dataVersion)) {
    const supported = listBundledVersionContexts()
      .filter((c) => c.capabilities.sameVersionEdit)
      .map((c) => `Java ${c.versionId} (DataVersion ${c.dataVersion})`)
      .join(", ");
    throw new Error(
      `Unsupported Minecraft DataVersion ${dataVersion} (${getVersionContext(dataVersion).versionId}) for ${context}. Verified same-version renovation currently supports: ${supported}.`,
    );
  }
}

const snapshotCache = new Map<number, McVersionSnapshot>();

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

/**
 * Loads the authentic offline block whitelist, physics predicates & item categories for a bundled
 * Minecraft DataVersion (`4671` -> 1.21.11, `4903` -> 26.2). NEVER silently substitutes another version!
 */
export function loadVersionSnapshot(dataVersion: number): McVersionSnapshot {
  const normalizedDv = Number.isFinite(dataVersion) ? Math.trunc(dataVersion) : 0;
  const cached = snapshotCache.get(normalizedDv);
  if (cached) return cached;
  const desc = BUNDLED_SNAPSHOTS.get(normalizedDv);
  if (!desc) {
    throw new Error(
      `UNSUPPORTED_SNAPSHOT_VERSION: No bundled offline physics/whitelist snapshot exists for DataVersion ${normalizedDv} (${getVersionContext(normalizedDv).versionId}).`,
    );
  }
  const dir = resolveDataDir(desc.versionDirName);
  const wl = JSON.parse(fs.readFileSync(path.join(dir, "blocks-whitelist.json"), "utf8")) as RawWhitelistFile;
  const ph = JSON.parse(fs.readFileSync(path.join(dir, "blocks-physics.json"), "utf8")) as RawPhysicsFile;
  const ic = JSON.parse(fs.readFileSync(path.join(dir, "item-categories.json"), "utf8")) as RawItemCategoriesFile;
  if (wl.dataVersion !== desc.dataVersion || ph.dataVersion !== desc.dataVersion) {
    throw new Error(
      `CORRUPT_SNAPSHOT_VERSION: data/${desc.versionDirName} declares dv=${wl.dataVersion}/${ph.dataVersion}, expected ${desc.dataVersion}.`,
    );
  }
  const snap: McVersionSnapshot = {
    versionId: wl.versionId,
    dataVersion: wl.dataVersion,
    blocks: wl.blocks,
    predicates: ph.predicates,
    physicsByBlock: ph.blocks,
    itemCategories: ic.items,
  };
  snapshotCache.set(normalizedDv, snap);
  return snap;
}

/**
 * Returns the bundled snapshot when available, or falls back to 1.21.11 strictly for read-only
 * diagnostic helpers on unbundled legacy blueprints (NEVER use for edit whitelisting!).
 */
export function loadVersionSnapshotOrFallbackReadOnly(dataVersion: number): McVersionSnapshot {
  const normalizedDv = Number.isFinite(dataVersion) ? Math.trunc(dataVersion) : 0;
  if (BUNDLED_SNAPSHOTS.has(normalizedDv)) {
    return loadVersionSnapshot(normalizedDv);
  }
  return loadVersionSnapshot(SUPPORTED_RENOVATION_DATA_VERSION);
}

export function loadMc12111Snapshot(): McVersionSnapshot {
  return loadVersionSnapshot(SUPPORTED_RENOVATION_DATA_VERSION);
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
