import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "fflate";
import { Int8, Int32, write as writeNbt } from "nbtify";
import {
  voxelIndex,
  VoxelPresence,
  type BlockStateSpec,
  type CanonicalVoxelIR,
  type CardinalDir,
  type Vec3,
} from "@renoblock/contracts";
import { assertVersionCapability } from "@renoblock/io";
import { getHangingEntityFootprint, isRedstoneComponent } from "@renoblock/core";

const MOJANG_MANIFEST_URL = "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";
const BMCLAPI_MANIFEST_URL = "https://bmclapi2.bangbang93.com/mc/game/version_manifest_v2.json";
const USER_AGENT = "Renoblock/0.0.1 (+https://github.com/yyty947/Renoblock)";

export const STRICT_MC_ID_RE = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/;
const STRICT_PROP_TOKEN_RE = /^[a-z0-9_]+$/;

export const GAMETEST_BATCH_MARKER_FILE = ".renoblock_gametest_batch";
const GAMETEST_BATCH_PREFIX = "rb_gt_batch_";
const GAMETEST_BATCH_MARKER_OWNER = "renoblock-gametest-batch-v1";

export const GAMETEST_MAX_SINGLE_TILE = 48;
export const GAMETEST_MAX_ARENA_AXIS = 192;
export const GAMETEST_MAX_ARENA_VOXELS = 512_000;
export const GAMETEST_MAX_ARENA_TILES = 16;

const COMMAND_BLOCK_IDS: ReadonlySet<string> = new Set([
  "minecraft:command_block",
  "minecraft:chain_command_block",
  "minecraft:repeating_command_block",
]);

const DECORATIVE_CONTROL_STRIP_BE_IDS: ReadonlySet<string> = new Set([
  "minecraft:command_block",
  "minecraft:chain_command_block",
  "minecraft:repeating_command_block",
  "minecraft:structure_block",
  "minecraft:jigsaw",
]);

const ALWAYS_FORBIDDEN_BLOCK_IDS: ReadonlySet<string> = new Set([
  "minecraft:test_block",
  "minecraft:test_instance_block",
]);

const DIR_DELTA: Readonly<Record<CardinalDir, readonly [number, number, number]>> = {
  north: [0, 0, -1],
  south: [0, 0, 1],
  east: [1, 0, 0],
  west: [-1, 0, 0],
  up: [0, 1, 0],
  down: [0, -1, 0],
};

const OPPOSITE_DIR: Readonly<Record<CardinalDir, CardinalDir>> = {
  north: "south",
  south: "north",
  east: "west",
  west: "east",
  up: "down",
  down: "up",
};

// MC Java 2D horizontal facing byte (paintings): 0=south, 1=west, 2=north, 3=east
const HORIZ_BYTE_TO_DIR: readonly CardinalDir[] = ["south", "west", "north", "east"];
// MC Java 3D facing byte (item frames): 0=down, 1=up, 2=north, 3=south, 4=west, 5=east
const FACING3D_BYTE_TO_DIR: readonly CardinalDir[] = ["down", "up", "north", "south", "west", "east"];

export interface EnsureServerJarOptions {
  readonly versionId: string; // e.g. "1.21.11"
  readonly acceptMojangEula: boolean;
  readonly mirror?: "auto" | "mojang" | "bmclapi";
  readonly cacheDir?: string;
  readonly log?: (msg: string) => void;
}

export interface ServerJarResult {
  readonly versionId: string;
  readonly jarPath: string;
  readonly sha1: string;
  readonly fromCache: boolean;
  readonly mirrorUsed: "cache" | "mojang" | "bmclapi";
}

export function getDefaultServerJarCacheDir(): string {
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
    return path.join(localAppData, "Renoblock", "mc-server");
  }
  const xdg = process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), ".cache");
  return path.join(xdg, "renoblock", "mc-server");
}

function rewriteToBmclapi(url: string): string {
  return url
    .replace("https://piston-meta.mojang.com/", "https://bmclapi2.bangbang93.com/")
    .replace("https://piston-data.mojang.com/", "https://bmclapi2.bangbang93.com/")
    .replace("https://launchermeta.mojang.com/", "https://bmclapi2.bangbang93.com/")
    .replace("https://launcher.mojang.com/", "https://bmclapi2.bangbang93.com/");
}

async function fetchBytesWithTimeout(
  url: string,
  timeoutMs = 180_000,
  onProgress?: (loadedBytes: number, totalBytes: number) => void,
): Promise<Uint8Array> {
  let cur = url;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Timeout after ${timeoutMs}ms`)), timeoutMs);
  try {
    for (let hop = 0; hop <= 5; hop++) {
      const res = await fetch(cur, { headers: { "User-Agent": USER_AGENT }, redirect: "manual", signal: controller.signal });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) throw new Error(`HTTP ${res.status} without Location`);
        cur = new URL(loc, cur).toString();
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${cur}`);
      const total = Number(res.headers.get("content-length") ?? 0);
      if (!res.body || !onProgress) return new Uint8Array(await res.arrayBuffer());
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let loaded = 0;
      let nextLog = 10 * 1024 * 1024;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        loaded += value.byteLength;
        if (loaded >= nextLog) {
          onProgress(loaded, total);
          nextLog += 10 * 1024 * 1024;
        }
      }
      const out = new Uint8Array(loaded);
      let off = 0;
      for (const ch of chunks) { out.set(ch, off); off += ch.byteLength; }
      return out;
    }
    throw new Error(`Too many redirects fetching ${url}`);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJsonWithTimeout<T>(url: string, timeoutMs = 20_000): Promise<T> {
  const bytes = await fetchBytesWithTimeout(url, timeoutMs);
  return JSON.parse(Buffer.from(bytes).toString("utf8")) as T;
}

/**
 * Downloads & SHA-1-verifies official Minecraft Java `server.jar` into user local cache
 * (outside the git workspace!) for headless `net.minecraft.gametest.Main` verification.
 */
export async function ensureVanillaServerJar(opts: EnsureServerJarOptions): Promise<ServerJarResult> {
  const { versionId, acceptMojangEula, mirror = "auto", log = () => {} } = opts;
  const cacheDir = opts.cacheDir ?? getDefaultServerJarCacheDir();
  if (fs.existsSync(cacheDir)) {
    const prefix = `${versionId}_server_`;
    const found = fs.readdirSync(cacheDir).find((f) => f.startsWith(prefix) && f.endsWith(".jar"));
    if (found) {
      return {
        versionId,
        jarPath: path.join(cacheDir, found),
        sha1: found.slice(prefix.length, -4),
        fromCache: true,
        mirrorUsed: "cache",
      };
    }
  }
  if (!acceptMojangEula) {
    throw new Error(`Minecraft ${versionId} server.jar not cached. Pass acceptMojangEula: true to download for headless GameTest.`);
  }

  fs.mkdirSync(cacheDir, { recursive: true });
  const order: Array<"mojang" | "bmclapi"> = mirror === "mojang" ? ["mojang"] : mirror === "bmclapi" ? ["bmclapi"] : ["mojang", "bmclapi"];
  let lastErr: unknown = null;

  for (const source of order) {
    try {
      const manifestUrl = source === "bmclapi" ? BMCLAPI_MANIFEST_URL : MOJANG_MANIFEST_URL;
      log(`[gametest] Fetching ${source} version manifest for ${versionId} server.jar...`);
      const manifest = await fetchJsonWithTimeout<{ versions: Array<{ id: string; url: string }> }>(manifestUrl, 20_000);
      const entry = manifest.versions.find((v) => v.id === versionId);
      if (!entry) throw new Error(`Version "${versionId}" not found in ${source} manifest`);

      const detailUrl = source === "bmclapi" ? rewriteToBmclapi(entry.url) : entry.url;
      const detail = await fetchJsonWithTimeout<{ downloads: { server?: { sha1: string; size: number; url: string } } }>(detailUrl, 20_000);
      if (!detail.downloads.server) throw new Error(`No server download for ${versionId}`);
      const expectedSha1 = detail.downloads.server.sha1.toLowerCase();
      const jarUrl = source === "bmclapi" ? rewriteToBmclapi(detail.downloads.server.url) : detail.downloads.server.url;

      log(`[gametest] Downloading ${versionId} server.jar (${(detail.downloads.server.size / (1024 * 1024)).toFixed(1)} MB) from ${source}...`);
      const bytes = await fetchBytesWithTimeout(jarUrl, 180_000, (loaded, total) => {
        const mb = (loaded / (1024 * 1024)).toFixed(1);
        const tot = total ? `/${(total / (1024 * 1024)).toFixed(1)} MB` : " MB";
        log(`[gametest]   downloaded ${mb}${tot}...`);
      });
      const actualSha1 = crypto.createHash("sha1").update(bytes).digest("hex").toLowerCase();
      if (actualSha1 !== expectedSha1) {
        throw new Error(`SHA-1 mismatch for server.jar: expected ${expectedSha1}, got ${actualSha1}`);
      }
      const finalPath = path.join(cacheDir, `${versionId}_server_${expectedSha1.slice(0, 8)}.jar`);
      const tmpPath = `${finalPath}.tmp_${process.pid}`;
      fs.writeFileSync(tmpPath, bytes);
      fs.renameSync(tmpPath, finalPath);
      log(`[gametest] Cached official ${versionId} server.jar at ${finalPath}`);
      return { versionId, jarPath: finalPath, sha1: expectedSha1, fromCache: false, mirrorUsed: source };
    } catch (err) {
      lastErr = err;
      log(`[gametest] Source ${source} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(`Failed to download ${versionId} server.jar: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
}

// ============================================================================
// P0-15: Isolated Per-Batch Temp Directory & Marker-Verified Cleanup
// ============================================================================

export interface IsolatedGameTestBatchDir {
  readonly workDir: string;
  readonly batchDir: string;
  readonly markerPath: string;
}

/**
 * Creates a unique per-batch temp directory inside `workDir` with an explicit ownership marker.
 * NEVER wipes caller-passed `workDir` directly!
 */
export function createIsolatedGameTestBatchDir(workDir: string): IsolatedGameTestBatchDir {
  const resolvedWorkDir = path.resolve(workDir);
  fs.mkdirSync(resolvedWorkDir, { recursive: true });
  const batchDir = fs.mkdtempSync(path.join(resolvedWorkDir, GAMETEST_BATCH_PREFIX));
  const markerPath = path.join(batchDir, GAMETEST_BATCH_MARKER_FILE);
  fs.writeFileSync(
    markerPath,
    JSON.stringify(
      {
        owner: GAMETEST_BATCH_MARKER_OWNER,
        pid: process.pid,
        createdAtIso: new Date().toISOString(),
      },
      null,
      2,
    ),
    { encoding: "utf8", flag: "wx" },
  );
  return { workDir: resolvedWorkDir, batchDir, markerPath };
}

/**
 * Removes ONLY a Renoblock GameTest batch directory after verifying its prefix, non-symlink
 * status, and `.renoblock_gametest_batch` ownership marker.
 */
export function cleanupIsolatedGameTestBatchDir(batchDir: string): boolean {
  const resolved = path.resolve(batchDir);
  if (!fs.existsSync(resolved)) return false;
  const stat = fs.lstatSync(resolved);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`GAMETEST_UNSAFE_CLEANUP_TARGET: "${resolved}" is not a regular batch directory`);
  }
  if (!path.basename(resolved).startsWith(GAMETEST_BATCH_PREFIX)) {
    throw new Error(`GAMETEST_UNSAFE_CLEANUP_TARGET: "${resolved}" does not have "${GAMETEST_BATCH_PREFIX}" prefix`);
  }
  const markerPath = path.join(resolved, GAMETEST_BATCH_MARKER_FILE);
  if (!fs.existsSync(markerPath)) {
    throw new Error(`GAMETEST_UNSAFE_CLEANUP_TARGET: missing "${GAMETEST_BATCH_MARKER_FILE}" marker in "${resolved}"`);
  }
  const markerStat = fs.lstatSync(markerPath);
  if (!markerStat.isFile() || markerStat.isSymbolicLink()) {
    throw new Error(`GAMETEST_UNSAFE_CLEANUP_TARGET: invalid "${GAMETEST_BATCH_MARKER_FILE}" marker in "${resolved}"`);
  }
  let parsed: { owner?: unknown } | null = null;
  try {
    parsed = JSON.parse(fs.readFileSync(markerPath, "utf8")) as { owner?: unknown };
  } catch {
    parsed = null;
  }
  if (!parsed || parsed.owner !== GAMETEST_BATCH_MARKER_OWNER) {
    throw new Error(`GAMETEST_UNSAFE_CLEANUP_TARGET: ownership marker mismatch in "${resolved}"`);
  }
  fs.rmSync(resolved, { recursive: true, force: true });
  return true;
}

// ============================================================================
// P0-15: Active Untrusted Control-Block Static Gate
// ============================================================================

export interface UntrustedControlBlockFinding {
  readonly code:
    | "ACTIVE_COMMAND_BLOCK"
    | "ACTIVE_STRUCTURE_BLOCK"
    | "ACTIVE_JIGSAW_BLOCK"
    | "UNTRUSTED_TEST_BLOCK"
    | "UNTRUSTED_TEST_INSTANCE_BLOCK"
    | "UNTRUSTED_COMMAND_BLOCK_MINECART";
  readonly id: string;
  readonly pos?: Vec3;
  readonly detail: string;
}

function isNbtTruthyByte(v: unknown): boolean {
  if (v === true) return true;
  if (typeof v === "number") return Number.isFinite(v) && v !== 0;
  if (typeof v === "bigint") return v !== 0n;
  if (v && typeof v === "object" && "valueOf" in v) {
    const prim = (v as { valueOf(): unknown }).valueOf();
    if (prim !== v) return isNbtTruthyByte(prim);
  }
  return false;
}

function readNbtNonEmptyString(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeControlId(rawId: unknown): string {
  if (typeof rawId !== "string") return "";
  const trimmed = rawId.trim().toLowerCase();
  if (!trimmed) return "";
  return trimmed.includes(":") ? trimmed : `minecraft:${trimmed}`;
}

function scanEntityTreeForForbiddenControl(
  rawObj: unknown,
  fallbackId: string | undefined,
  pos: Vec3 | undefined,
  findings: UntrustedControlBlockFinding[],
  depth = 0,
): void {
  if (depth > 16) return;
  const rec = rawObj && typeof rawObj === "object" && !Array.isArray(rawObj) ? (rawObj as Record<string, unknown>) : null;
  const id = normalizeControlId(rec?.id ?? fallbackId);
  if (id === "minecraft:command_block_minecart") {
    findings.push({
      code: "UNTRUSTED_COMMAND_BLOCK_MINECART",
      id,
      ...(pos ? { pos } : {}),
      detail: depth > 0 ? "Forbidden command_block_minecart found inside entity Passengers" : "Forbidden command_block_minecart entity",
    });
  }
  if (rec && Array.isArray(rec.Passengers)) {
    for (const p of rec.Passengers) {
      scanEntityTreeForForbiddenControl(p, undefined, pos, findings, depth + 1);
    }
  }
}

/**
 * Statically scans a build before GameTest export/execution to reject active or untrusted control
 * blocks/entities while permitting completely empty decorative command/structure/jigsaw blocks
 * (whose BlockEntities are stripped before writing StructureTemplate NBT).
 */
export function scanUntrustedControlBlocks(ir: CanonicalVoxelIR): UntrustedControlBlockFinding[] {
  const findings: UntrustedControlBlockFinding[] = [];
  const beByPos = new Map<string, { readonly pos: Vec3; readonly id: string; readonly raw: Record<string, unknown> }>();
  for (const be of ir.sidecar.blockEntities) {
    const raw = be.rawNbt && typeof be.rawNbt === "object" ? (be.rawNbt as Record<string, unknown>) : {};
    const id = normalizeControlId(raw.id ?? be.meta.id);
    beByPos.set(`${be.pos.x},${be.pos.y},${be.pos.z}`, { pos: be.pos, id, raw });
  }

  const checkedBeKeys = new Set<string>();
  const { x: sx, y: sy, z: sz } = ir.size;
  for (let y = 0; y < sy; y++) {
    for (let z = 0; z < sz; z++) {
      for (let x = 0; x < sx; x++) {
        const idx = voxelIndex(x, y, z, ir.size);
        if (ir.presence[idx] !== VoxelPresence.BLOCK) continue;
        const blkId = ir.palette[ir.paletteIndices[idx]!]!.blockId;
        const key = `${x},${y},${z}`;
        const beEntry = beByPos.get(key);
        const rawBe = beEntry?.raw;
        if (beEntry) checkedBeKeys.add(key);

        if (ALWAYS_FORBIDDEN_BLOCK_IDS.has(blkId)) {
          findings.push({
            code: blkId === "minecraft:test_block" ? "UNTRUSTED_TEST_BLOCK" : "UNTRUSTED_TEST_INSTANCE_BLOCK",
            id: blkId,
            pos: { x, y, z },
            detail: `Untrusted GameTest control block "${blkId}" at (${x},${y},${z})`,
          });
        } else if (COMMAND_BLOCK_IDS.has(blkId)) {
          const cmd = rawBe ? readNbtNonEmptyString(rawBe.Command) : null;
          const auto = rawBe ? isNbtTruthyByte(rawBe.auto) : false;
          if (cmd !== null || auto) {
            findings.push({
              code: "ACTIVE_COMMAND_BLOCK",
              id: blkId,
              pos: { x, y, z },
              detail: `Active "${blkId}" at (${x},${y},${z}) (${cmd !== null ? "non-empty Command" : "auto=1"})`,
            });
          }
        } else if (blkId === "minecraft:structure_block") {
          const name = rawBe ? readNbtNonEmptyString(rawBe.name) : null;
          if (name !== null) {
            findings.push({
              code: "ACTIVE_STRUCTURE_BLOCK",
              id: blkId,
              pos: { x, y, z },
              detail: `Active structure_block with non-empty name at (${x},${y},${z})`,
            });
          }
        } else if (blkId === "minecraft:jigsaw") {
          const target = rawBe ? readNbtNonEmptyString(rawBe.target) : null;
          if (target !== null) {
            findings.push({
              code: "ACTIVE_JIGSAW_BLOCK",
              id: blkId,
              pos: { x, y, z },
              detail: `Active jigsaw with non-empty target at (${x},${y},${z})`,
            });
          }
        }
      }
    }
  }

  // Also scan any sidecar BE whose position didn't match a scanned voxel (defensive check!)
  for (const [key, beEntry] of beByPos.entries()) {
    if (checkedBeKeys.has(key)) continue;
    const { id, pos, raw } = beEntry;
    if (ALWAYS_FORBIDDEN_BLOCK_IDS.has(id)) {
      findings.push({
        code: id === "minecraft:test_block" ? "UNTRUSTED_TEST_BLOCK" : "UNTRUSTED_TEST_INSTANCE_BLOCK",
        id,
        pos,
        detail: `Untrusted GameTest control BlockEntity "${id}" at (${pos.x},${pos.y},${pos.z})`,
      });
    } else if (COMMAND_BLOCK_IDS.has(id)) {
      const cmd = readNbtNonEmptyString(raw.Command);
      const auto = isNbtTruthyByte(raw.auto);
      if (cmd !== null || auto) {
        findings.push({
          code: "ACTIVE_COMMAND_BLOCK",
          id,
          pos,
          detail: `Active "${id}" BlockEntity at (${pos.x},${pos.y},${pos.z})`,
        });
      }
    } else if (id === "minecraft:structure_block" && readNbtNonEmptyString(raw.name) !== null) {
      findings.push({
        code: "ACTIVE_STRUCTURE_BLOCK",
        id,
        pos,
        detail: `Active structure_block BlockEntity at (${pos.x},${pos.y},${pos.z})`,
      });
    } else if (id === "minecraft:jigsaw" && readNbtNonEmptyString(raw.target) !== null) {
      findings.push({
        code: "ACTIVE_JIGSAW_BLOCK",
        id,
        pos,
        detail: `Active jigsaw BlockEntity at (${pos.x},${pos.y},${pos.z})`,
      });
    }
  }

  // Scan entities & nested Passengers for command_block_minecart
  for (const ent of ir.sidecar.entities) {
    scanEntityTreeForForbiddenControl(ent.rawNbt, ent.meta.id, ent.meta.anchor.pos, findings, 0);
  }

  return findings;
}

export function assertNoUntrustedControlBlocks(ir: CanonicalVoxelIR, contextLabel = "gametest"): void {
  const findings = scanUntrustedControlBlocks(ir);
  if (findings.length > 0) {
    const sample = findings
      .slice(0, 5)
      .map((f) => `${f.code}:${f.detail}`)
      .join("; ");
    throw new Error(
      `GAMETEST_UNTRUSTED_CONTROL_BLOCK(${contextLabel}): rejected ${findings.length} untrusted control block/entity item(s): ${sample}`,
    );
  }
}

// ============================================================================
// Declarative RedstoneActionContract (Zero Raw User Command Strings!)
// ============================================================================

export type RedstoneActionStep =
  | {
      readonly kind: "wait_ticks";
      readonly ticks: number;
      readonly label?: string;
    }
  | {
      readonly kind: "toggle_lever";
      readonly pos: Vec3;
      readonly targetPowered?: boolean;
      readonly label?: string;
    }
  | {
      readonly kind: "press_button";
      readonly pos: Vec3;
      readonly pulseTicks?: number;
      readonly label?: string;
    }
  | {
      readonly kind: "assert_block";
      readonly pos: Vec3;
      readonly blockId: string;
      readonly properties?: Readonly<Record<string, string>>;
      readonly negate?: boolean;
      readonly label?: string;
    }
  | {
      readonly kind: "poll_every_tick";
      readonly pos: Vec3;
      readonly blockId: string;
      readonly properties?: Readonly<Record<string, string>>;
      readonly negate?: boolean;
      readonly durationTicks: number;
      readonly minHits?: number;
      readonly maxHits?: number;
      readonly concurrent?: boolean;
      readonly label?: string;
    }
  | {
      readonly kind: "assert_no_dropped_items";
      readonly label?: string;
    }
  | {
      readonly kind: "assert_entity_count";
      readonly entityId: string;
      readonly minCount: number;
      readonly maxCount?: number;
      readonly label?: string;
    }
  | {
      readonly kind: "assert_container_non_empty";
      readonly pos: Vec3;
      readonly minSlots?: number;
      readonly label?: string;
    };

export interface RedstoneActionContract {
  /** Initial ticks to let placed structures settle before step 0 (default: 25). */
  readonly settleTicks?: number;
  /** Also run full static baseline retention assertions after contract steps (default: false when contract is set). */
  readonly runBaselineRetentionChecks?: boolean;
  readonly steps: readonly RedstoneActionStep[];
}

export type RedstoneTestContract = RedstoneActionContract;

// ============================================================================
// Minimum-Coupling Multi-Tile Split Finder (Breaks 48x46x45 Limit Safely!)
// ============================================================================

export interface TileSliceBounds {
  readonly tileId: string;
  readonly gridIndex: { readonly ix: number; readonly iy: number; readonly iz: number };
  readonly min: Vec3; // inclusive
  readonly max: Vec3; // inclusive
  readonly size: Vec3;
  readonly hasFloorPad: boolean;
}

export interface TileSeamCrossing {
  readonly axis: "x" | "y" | "z";
  readonly splitCoord: number; // cut between (splitCoord - 1) and splitCoord
  readonly kind:
    | "attachment_or_multiblock"
    | "observer_or_piston"
    | "fluid"
    | "dual_redstone"
    | "single_redstone"
    | "block_entity"
    | "entity";
  readonly posA: Vec3;
  readonly posB: Vec3;
  readonly detail: string;
}

export interface TileSplitPlan {
  readonly splitsX: readonly number[];
  readonly splitsY: readonly number[];
  readonly splitsZ: readonly number[];
  readonly tiles: readonly TileSliceBounds[];
  readonly seamCrossings: readonly TileSeamCrossing[];
  readonly totalPenalty: number;
  readonly requiresMultiTile: boolean;
}

export interface DisjointArenaLayout {
  readonly testId: string;
  readonly testIndex: number;
  readonly arenaOrigin: Vec3;
  readonly buildSize: Vec3;
  readonly forceloadMin: { readonly x: number; readonly z: number };
  readonly forceloadMax: { readonly x: number; readonly z: number };
}

export interface GameTestBuildSpec {
  readonly testId: string; // lowercase [a-z0-9_]
  readonly ir: CanonicalVoxelIR;
  /** Optional explicit expectation: true = expect PASS (healthy build), false = expect FAIL (deliberate broken bad-case!). */
  readonly expectPass?: boolean;
  /** Optional substring expected in failureMessage (or captured [RB-FAIL] reason) when expectPass is false! */
  readonly expectedFailureMatch?: string;
  /** Optional extra coords of reskinned walls to assert exact blockId intact after ticks. */
  readonly assertBlocks?: readonly { readonly x: number; readonly y: number; readonly z: number; readonly blockId: string }[];
  /** Optional declarative redstone action/assertion contract (ZERO raw commands!). */
  readonly actionContract?: RedstoneActionContract;
  /** Optional override to force multi-tile harness + disjoint absolute arena even for small builds. */
  readonly useMultiTileArena?: boolean;
}

export type JunitCaseStatus = "passed" | "failed" | "timeout" | "error" | "skipped" | "missing" | "unexpected" | "duplicate";

export interface GameTestStdoutTelemetry {
  readonly actualFinalTick: number | null;
  readonly observedTicks: readonly number[];
  readonly executedAssertionNames: readonly string[];
  readonly passedAssertionNames: readonly string[];
  readonly failedAssertionNames: readonly string[];
  readonly failReasons: readonly string[];
}

export interface GameTestCaseResult {
  readonly testId: string;
  readonly status: JunitCaseStatus;
  readonly passed: boolean;
  readonly expectedPass: boolean;
  readonly matchesExpectation: boolean;
  readonly durationSec: number;
  readonly failureMessage?: string;
  readonly tileCount?: number;
  readonly arenaOrigin?: Vec3;
  readonly seamCrossings?: readonly TileSeamCrossing[];
  /** Highest actually executed mcfunction tick observed from `[RB-TICK:<id>:<tick>]` stdout telemetry (null if never emitted). */
  readonly actualFinalTick: number | null;
  /** Ordered deduplicated list of executed assertion names observed from `[RB-ASSERT:<id>:<stepName>:ok|fail]` stdout telemetry. */
  readonly executedAssertionNames: readonly string[];
  /** Ordered deduplicated list of failed assertion names observed from `[RB-ASSERT:<id>:<stepName>:fail]` stdout telemetry. */
  readonly failedAssertionNames: readonly string[];
  /** Real observed outcome summary derived from stdout telemetry + JUnit XML (never silently echoing plannedTicks). */
  readonly observedReason: string;
}

export interface HeadlessGameTestSummary {
  readonly passed: boolean;
  readonly engine: "gametest";
  readonly ticksRun: number;
  readonly plannedTicks: number;
  /** Maximum actually observed `[RB-TICK:<id>:<tick>]` tick across the batch (null if no tick telemetry was observed). */
  readonly actualFinalTick: number | null;
  /** Ordered deduplicated list of executed assertion names observed from `[RB-ASSERT:...]` stdout telemetry across the batch. */
  readonly executedAssertionNames: readonly string[];
  /** Real observed outcome summary derived from stdout telemetry + JUnit XML. */
  readonly observedReason: string;
  readonly cases: readonly GameTestCaseResult[];
  readonly junitXmlPath: string;
  readonly batchDir: string;
  readonly seamCrossings: Readonly<Record<string, readonly TileSeamCrossing[]>>;
  readonly notes: string;
}

export type HeadlessGameTestResult = HeadlessGameTestSummary;

// ============================================================================
// Entity Security/Fidelity Helpers
// ============================================================================

function sanitizeId(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "") || "build_test";
}

function scoreKeyForTestId(testId: string): string {
  const hash = crypto.createHash("sha256").update(testId).digest("hex").slice(0, 8);
  return hash;
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  const n = typeof raw === "bigint" ? Number(raw) : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.trunc(n);
  if (i < min) return min;
  if (i > max) return max;
  return i;
}

function assertStrictMcId(id: string, context: string): string {
  if (typeof id !== "string" || !STRICT_MC_ID_RE.test(id)) {
    throw new Error(`GAMETEST_INVALID_IDENTIFIER(${context}): "${String(id)}" does not match ${STRICT_MC_ID_RE}`);
  }
  return id;
}

function formatValidatedBlockSelector(
  blockId: string,
  properties: Readonly<Record<string, string>> | undefined,
  context: string,
): string {
  const cleanId = assertStrictMcId(blockId, context);
  if (!properties) return cleanId;
  const keys = Object.keys(properties).sort();
  if (keys.length === 0) return cleanId;
  const pairs: string[] = [];
  for (const k of keys) {
    const v = String(properties[k]);
    if (!STRICT_PROP_TOKEN_RE.test(k) || !STRICT_PROP_TOKEN_RE.test(v)) {
      throw new Error(`GAMETEST_INVALID_BLOCK_PROPERTY(${context}): invalid "${k}=${v}"`);
    }
    pairs.push(`${k}=${v}`);
  }
  return `${cleanId}[${pairs.join(",")}]`;
}

function stripRawBeCoords(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === "x" || k === "y" || k === "z") continue;
    out[k] = v;
  }
  return out;
}

function stripEntityAnchorFieldsRecursive(raw: Record<string, unknown>, depth = 0): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (
      k === "UUID" ||
      k === "UUIDMost" ||
      k === "UUIDLeast" ||
      k === "Pos" ||
      k === "block_pos" ||
      k === "TileX" ||
      k === "TileY" ||
      k === "TileZ"
    ) {
      continue;
    }
    if (k === "Passengers" && Array.isArray(v) && depth < 16) {
      copy[k] = v.map((passenger) =>
        passenger && typeof passenger === "object" && !Array.isArray(passenger)
          ? stripEntityAnchorFieldsRecursive(passenger as Record<string, unknown>, depth + 1)
          : passenger,
      );
      continue;
    }
    copy[k] = v;
  }
  return copy;
}

/**
 * Strips world-anchored coordinates (`Pos`, `block_pos`, `TileX/Y/Z`, `UUID*`) recursively
 * (including nested `Passengers` lists!) and shifts the entity's structure-local position.
 */
export function shiftEntityForStructure(
  raw: Record<string, unknown>,
  yOffset: number,
  xOffset = 0,
  zOffset = 0,
): {
  blockPos: [Int32, Int32, Int32];
  pos: [number, number, number];
  nbt: Record<string, unknown>;
} | null {
  const copy = stripEntityAnchorFieldsRecursive(raw, 0);
  const posArr = Array.isArray(raw.Pos) ? (raw.Pos as unknown[]).map(Number) : null;
  if (!posArr || posArr.length < 3 || !posArr.every(Number.isFinite)) return null;
  const px = posArr[0]! + xOffset;
  const py = posArr[1]! + yOffset;
  const pz = posArr[2]! + zOffset;

  let bx = Math.floor(px);
  let by = Math.floor(py);
  let bz = Math.floor(pz);
  if (Array.isArray(raw.block_pos) && raw.block_pos.length >= 3) {
    bx = Math.round(Number(raw.block_pos[0])) + xOffset;
    by = Math.round(Number(raw.block_pos[1])) + yOffset;
    bz = Math.round(Number(raw.block_pos[2])) + zOffset;
  } else if (raw.block_pos instanceof Int32Array && raw.block_pos.length >= 3) {
    bx = raw.block_pos[0]! + xOffset;
    by = raw.block_pos[1]! + yOffset;
    bz = raw.block_pos[2]! + zOffset;
  } else if (
    typeof raw.TileX === "number" &&
    typeof raw.TileY === "number" &&
    typeof raw.TileZ === "number"
  ) {
    bx = Math.round(raw.TileX) + xOffset;
    by = Math.round(raw.TileY) + yOffset;
    bz = Math.round(raw.TileZ) + zOffset;
  }

  return {
    blockPos: [new Int32(bx), new Int32(by), new Int32(bz)],
    pos: [px, py, pz],
    nbt: copy,
  };
}

function formatPaintingSummonCommand(raw: Record<string, unknown>, coordExpr: string): string {
  const fByte = clampInt(raw.facing ?? raw.Facing, 0, 3, 0);
  const rawVariant =
    typeof raw.variant === "string"
      ? raw.variant
      : typeof raw.Motive === "string"
        ? raw.Motive
        : "";
  const safeVariant = STRICT_MC_ID_RE.test(rawVariant) ? rawVariant : "minecraft:kebab";
  return `summon minecraft:painting ${coordExpr} {facing:${fByte}b,variant:"${safeVariant}"}`;
}

function formatItemFrameSummonCommand(
  id: "minecraft:item_frame" | "minecraft:glow_item_frame",
  raw: Record<string, unknown>,
  coordExpr: string,
): string {
  const fByte = clampInt(raw.Facing ?? raw.facing, 0, 5, 2);
  const itemRot = clampInt(raw.ItemRotation, 0, 7, 0);
  const rawItem = raw.Item && typeof raw.Item === "object" && !Array.isArray(raw.Item) ? (raw.Item as Record<string, unknown>) : null;
  const rawItemId = typeof rawItem?.id === "string" ? rawItem.id : "";
  const safeItemId = STRICT_MC_ID_RE.test(rawItemId) ? rawItemId : null;
  if (safeItemId) {
    return `summon ${id} ${coordExpr} {Facing:${fByte}b,Fixed:0b,ItemRotation:${itemRot}b,Item:{id:"${safeItemId}",count:1}}`;
  }
  return `summon ${id} ${coordExpr} {Facing:${fByte}b,Fixed:0b,ItemRotation:${itemRot}b}`;
}

// ============================================================================
// Minimum-Coupling Split Finder Implementation
// ============================================================================

function blockSpecAt(ir: CanonicalVoxelIR, x: number, y: number, z: number): BlockStateSpec | null {
  if (x < 0 || y < 0 || z < 0 || x >= ir.size.x || y >= ir.size.y || z >= ir.size.z) return null;
  const i = voxelIndex(x, y, z, ir.size);
  if (ir.presence[i] !== VoxelPresence.BLOCK) return null;
  return ir.palette[ir.paletteIndices[i]!]!;
}

function isCardinalDir(v: string | undefined): v is CardinalDir {
  return v === "north" || v === "south" || v === "east" || v === "west" || v === "up" || v === "down";
}

function isFluidOrWaterlogged(spec: BlockStateSpec | null): boolean {
  if (!spec) return false;
  if (spec.blockId === "minecraft:water" || spec.blockId === "minecraft:lava" || spec.blockId === "minecraft:bubble_column") {
    return true;
  }
  return spec.properties.waterlogged === "true";
}

function isConnectableBlock(spec: BlockStateSpec | null): boolean {
  if (!spec) return false;
  const id = spec.blockId;
  return (
    id.endsWith("_fence") ||
    id.endsWith("_wall") ||
    id.endsWith("_pane") ||
    id === "minecraft:iron_bars" ||
    id.endsWith("_stairs") ||
    id.endsWith("_fence_gate") ||
    id === "minecraft:chest" ||
    id === "minecraft:trapped_chest" ||
    id === "minecraft:chorus_plant" ||
    id === "minecraft:tripwire"
  );
}

function isObserverOrPiston(spec: BlockStateSpec | null): boolean {
  if (!spec) return false;
  return (
    spec.blockId === "minecraft:observer" ||
    spec.blockId === "minecraft:piston" ||
    spec.blockId === "minecraft:sticky_piston"
  );
}

/** Returns all attachment/multiblock partner directions that MUST NOT be split across a tile seam. */
function getHardCoupledDirs(spec: BlockStateSpec): CardinalDir[] {
  const id = spec.blockId;
  const p = spec.properties;
  const dirs: CardinalDir[] = [];
  const facing = isCardinalDir(p.facing) ? p.facing : undefined;

  // Wall-mounted blocks attach to opposite(facing)
  if (
    id.endsWith("_wall_torch") ||
    id === "minecraft:wall_torch" ||
    id === "minecraft:soul_wall_torch" ||
    id === "minecraft:redstone_wall_torch" ||
    id.endsWith("_wall_sign") ||
    id.endsWith("_wall_hanging_sign") ||
    id.endsWith("_wall_banner") ||
    id.endsWith("_wall_head") ||
    id.endsWith("_wall_skull") ||
    id.endsWith("_wall_fan") ||
    id === "minecraft:ladder" ||
    id === "minecraft:tripwire_hook" ||
    id === "minecraft:cocoa" ||
    id === "minecraft:amethyst_cluster" ||
    id.endsWith("_amethyst_bud")
  ) {
    if (facing) dirs.push(OPPOSITE_DIR[facing]);
    return dirs;
  }

  // Face-attachable (lever, buttons, grindstone)
  if (id === "minecraft:lever" || id.endsWith("_button") || id === "minecraft:grindstone") {
    if (p.face === "floor") dirs.push("down");
    else if (p.face === "ceiling") dirs.push("up");
    else if (p.face === "wall" && facing) dirs.push(OPPOSITE_DIR[facing]);
    return dirs;
  }

  // Bell
  if (id === "minecraft:bell") {
    if (p.attachment === "floor") dirs.push("down");
    else if (p.attachment === "ceiling") dirs.push("up");
    else if ((p.attachment === "single_wall" || p.attachment === "double_wall") && facing) {
      dirs.push(facing);
      if (p.attachment === "double_wall") dirs.push(OPPOSITE_DIR[facing]);
    }
    return dirs;
  }

  // Lantern / hanging signs
  if (id === "minecraft:lantern" || id === "minecraft:soul_lantern") {
    dirs.push(p.hanging === "true" ? "up" : "down");
    return dirs;
  }
  if (id.endsWith("_hanging_sign")) {
    dirs.push("up");
    return dirs;
  }

  // Floor-supported redstone & fragile attachments
  if (
    id === "minecraft:redstone_wire" ||
    id === "minecraft:repeater" ||
    id === "minecraft:comparator" ||
    id === "minecraft:torch" ||
    id === "minecraft:soul_torch" ||
    id === "minecraft:redstone_torch" ||
    id.endsWith("_pressure_plate") ||
    id.endsWith("rail") ||
    id.endsWith("_carpet") ||
    id === "minecraft:snow" ||
    id.endsWith("_sign") ||
    id.endsWith("_banner") ||
    id === "minecraft:cake"
  ) {
    dirs.push("down");
    return dirs;
  }

  // Doors (2-block vertical + floor)
  if (id.endsWith("_door")) {
    if (p.half === "upper") dirs.push("down");
    else {
      dirs.push("up");
      dirs.push("down");
    }
    return dirs;
  }

  // Double-height plants
  if (
    id === "minecraft:tall_grass" ||
    id === "minecraft:large_fern" ||
    id === "minecraft:sunflower" ||
    id === "minecraft:lilac" ||
    id === "minecraft:rose_bush" ||
    id === "minecraft:peony" ||
    id === "minecraft:pitcher_plant"
  ) {
    dirs.push(p.half === "upper" ? "down" : "up");
    return dirs;
  }

  // Beds (2-block horizontal)
  if (id.endsWith("_bed") && facing) {
    dirs.push(p.part === "head" ? OPPOSITE_DIR[facing] : facing);
    return dirs;
  }

  // Double chests (left/right partner)
  if ((id === "minecraft:chest" || id === "minecraft:trapped_chest") && (p.type === "left" || p.type === "right") && facing) {
    const cwMap: Readonly<Record<string, CardinalDir>> = {
      north: "east",
      east: "south",
      south: "west",
      west: "north",
    };
    const ccwMap: Readonly<Record<string, CardinalDir>> = {
      north: "west",
      west: "south",
      south: "east",
      east: "north",
    };
    const partnerDir = p.type === "left" ? cwMap[facing] : ccwMap[facing];
    if (partnerDir) dirs.push(partnerDir);
    return dirs;
  }

  // Extended piston <-> piston_head
  if ((id === "minecraft:piston" || id === "minecraft:sticky_piston") && p.extended === "true" && facing) {
    dirs.push(facing);
    return dirs;
  }
  if (id === "minecraft:piston_head" && facing) {
    dirs.push(OPPOSITE_DIR[facing]);
    return dirs;
  }

  // Multi-face vines/lichen
  if (id === "minecraft:vine" || id === "minecraft:glow_lichen" || id === "minecraft:sculk_vein") {
    for (const d of ["north", "south", "east", "west", "up", "down"] as const) {
      if (p[d] === "true") dirs.push(d);
    }
  }

  return dirs;
}

const PENALTY_HARD_COUPLE = 100_000;
const PENALTY_OBSERVER_PISTON = 1_000;
const PENALTY_FLUID = 500;
const PENALTY_DUAL_REDSTONE = 200;
const PENALTY_SINGLE_RS_BE_ENT = 50;
const PENALTY_BUFFER_1HOP_RS_BE = 10;
const PENALTY_BUFFER_2HOP_RS_BE = 2;
const PENALTY_CONNECTABLE = 5;
const PENALTY_SOLID = 1;
// Prefer minimum tile count unless avoiding a +100,000 hard coupling seam!
const PENALTY_EXTRA_TILE_OVERHEAD = 5_000;

interface PlaneEval {
  readonly penalty: number;
  readonly crossings: readonly TileSeamCrossing[];
}

function evaluateSplitPlane(
  ir: CanonicalVoxelIR,
  axis: "x" | "y" | "z",
  splitCoord: number,
  bePosSet: ReadonlySet<string>,
  entityPosSet: ReadonlySet<string>,
  hangingCouplings: ReadonlyArray<{ readonly cell: Vec3; readonly partner: Vec3; readonly detail: string }>,
): PlaneEval {
  const { x: sx, y: sy, z: sz } = ir.size;
  const dirAtoB: CardinalDir = axis === "x" ? "east" : axis === "y" ? "up" : "south";
  const dirBtoA: CardinalDir = OPPOSITE_DIR[dirAtoB];

  let penalty = 0;
  const crossings: TileSeamCrossing[] = [];

  // 1) Hanging entity footprint & back-wall support crossings (+100,000)
  for (const hc of hangingCouplings) {
    const c1 = hc.cell[axis];
    const c2 = hc.partner[axis];
    if ((c1 < splitCoord && c2 >= splitCoord) || (c2 < splitCoord && c1 >= splitCoord)) {
      penalty += PENALTY_HARD_COUPLE;
      crossings.push({
        axis,
        splitCoord,
        kind: "attachment_or_multiblock",
        posA: c1 < splitCoord ? hc.cell : hc.partner,
        posB: c1 < splitCoord ? hc.partner : hc.cell,
        detail: hc.detail,
      });
    }
  }

  // 2) Iterate over every adjacent voxel pair (pA, pB) across the plane (splitCoord - 1 | splitCoord)
  const evalPair = (ax: number, ay: number, az: number, bx: number, by: number, bz: number): void => {
    const blkA = blockSpecAt(ir, ax, ay, az);
    const blkB = blockSpecAt(ir, bx, by, bz);
    const keyA = `${ax},${ay},${az}`;
    const keyB = `${bx},${by},${bz}`;
    const hasBeA = bePosSet.has(keyA);
    const hasBeB = bePosSet.has(keyB);
    const hasEntA = entityPosSet.has(keyA);
    const hasEntB = entityPosSet.has(keyB);

    // 1-hop & 2-hop conductor/proximity buffer behind the seam (keeps seams away from redstone/BE zones without reporting false crossings)
    const stepX = axis === "x" ? 1 : 0;
    const stepY = axis === "y" ? 1 : 0;
    const stepZ = axis === "z" ? 1 : 0;
    const checkBuffer = (x: number, y: number, z: number, weight: number): void => {
      const b = blockSpecAt(ir, x, y, z);
      if ((b && isRedstoneComponent(b.blockId)) || bePosSet.has(`${x},${y},${z}`)) {
        penalty += weight;
      }
    };
    checkBuffer(ax - stepX, ay - stepY, az - stepZ, PENALTY_BUFFER_1HOP_RS_BE);
    checkBuffer(bx + stepX, by + stepY, bz + stepZ, PENALTY_BUFFER_1HOP_RS_BE);
    checkBuffer(ax - 2 * stepX, ay - 2 * stepY, az - 2 * stepZ, PENALTY_BUFFER_2HOP_RS_BE);
    checkBuffer(bx + 2 * stepX, by + 2 * stepY, bz + 2 * stepZ, PENALTY_BUFFER_2HOP_RS_BE);

    if (!blkA && !blkB && !hasBeA && !hasBeB && !hasEntA && !hasEntB) return;

    const posA: Vec3 = { x: ax, y: ay, z: az };
    const posB: Vec3 = { x: bx, y: by, z: bz };

    // Cross-seam hard attachments / double chests / beds / doors / extended piston heads
    let hardCoupled = false;
    if (blkA && getHardCoupledDirs(blkA).includes(dirAtoB)) {
      hardCoupled = true;
      penalty += PENALTY_HARD_COUPLE;
      crossings.push({
        axis,
        splitCoord,
        kind: "attachment_or_multiblock",
        posA,
        posB,
        detail: `${blkA.blockId} attached/coupled across ${axis}=${splitCoord - 1}|${splitCoord}`,
      });
    }
    if (blkB && getHardCoupledDirs(blkB).includes(dirBtoA)) {
      hardCoupled = true;
      penalty += PENALTY_HARD_COUPLE;
      crossings.push({
        axis,
        splitCoord,
        kind: "attachment_or_multiblock",
        posA,
        posB,
        detail: `${blkB.blockId} attached/coupled across ${axis}=${splitCoord - 1}|${splitCoord}`,
      });
    }

    // Cross-seam observer or piston
    const obsPistA = isObserverOrPiston(blkA);
    const obsPistB = isObserverOrPiston(blkB);
    if (!hardCoupled && (obsPistA || obsPistB)) {
      const fA = blkA?.properties.facing;
      const fB = blkB?.properties.facing;
      const crossesA = obsPistA && (fA === dirAtoB || fA === dirBtoA);
      const crossesB = obsPistB && (fB === dirAtoB || fB === dirBtoA);
      if (crossesA || crossesB) {
        penalty += PENALTY_OBSERVER_PISTON;
        crossings.push({
          axis,
          splitCoord,
          kind: "observer_or_piston",
          posA,
          posB,
          detail: `${crossesA ? blkA!.blockId : blkB!.blockId} crosses ${axis}=${splitCoord - 1}|${splitCoord}`,
        });
      }
    }

    // Cross-seam fluid
    if (isFluidOrWaterlogged(blkA) || isFluidOrWaterlogged(blkB)) {
      penalty += PENALTY_FLUID;
      crossings.push({
        axis,
        splitCoord,
        kind: "fluid",
        posA,
        posB,
        detail: `Fluid/waterlogged block crosses ${axis}=${splitCoord - 1}|${splitCoord}`,
      });
    }

    // Redstone crossing (dual-side vs single-side)
    const rsA = blkA !== null && isRedstoneComponent(blkA.blockId);
    const rsB = blkB !== null && isRedstoneComponent(blkB.blockId);
    if (rsA && rsB) {
      penalty += PENALTY_DUAL_REDSTONE;
      crossings.push({
        axis,
        splitCoord,
        kind: "dual_redstone",
        posA,
        posB,
        detail: `Dual-side redstone (${blkA!.blockId} | ${blkB!.blockId})`,
      });
    } else if (rsA || rsB) {
      penalty += PENALTY_SINGLE_RS_BE_ENT;
      crossings.push({
        axis,
        splitCoord,
        kind: "single_redstone",
        posA,
        posB,
        detail: `Single-side redstone (${rsA ? blkA!.blockId : blkB!.blockId}) touches seam`,
      });
    }

    // BE & Entity adjacency to seam
    if (hasBeA || hasBeB) {
      penalty += (hasBeA ? PENALTY_SINGLE_RS_BE_ENT : 0) + (hasBeB ? PENALTY_SINGLE_RS_BE_ENT : 0);
      crossings.push({
        axis,
        splitCoord,
        kind: "block_entity",
        posA,
        posB,
        detail: `BlockEntity adjacent to ${axis}=${splitCoord - 1}|${splitCoord}`,
      });
    }
    if (hasEntA || hasEntB) {
      penalty += (hasEntA ? PENALTY_SINGLE_RS_BE_ENT : 0) + (hasEntB ? PENALTY_SINGLE_RS_BE_ENT : 0);
      crossings.push({
        axis,
        splitCoord,
        kind: "entity",
        posA,
        posB,
        detail: `Entity adjacent to ${axis}=${splitCoord - 1}|${splitCoord}`,
      });
    }

    // Connectable cross-seam contact (+5)
    if ((isConnectableBlock(blkA) && blkB !== null) || (isConnectableBlock(blkB) && blkA !== null)) {
      penalty += PENALTY_CONNECTABLE;
    }

    // Solid cross-seam contact (+1)
    if (blkA && blkB) penalty += PENALTY_SOLID;
  };

  if (axis === "x") {
    const ax = splitCoord - 1;
    const bx = splitCoord;
    for (let y = 0; y < sy; y++) {
      for (let z = 0; z < sz; z++) {
        evalPair(ax, y, z, bx, y, z);
      }
    }
  } else if (axis === "y") {
    const ay = splitCoord - 1;
    const by = splitCoord;
    for (let z = 0; z < sz; z++) {
      for (let x = 0; x < sx; x++) {
        evalPair(x, ay, z, x, by, z);
      }
    }
  } else {
    const az = splitCoord - 1;
    const bz = splitCoord;
    for (let y = 0; y < sy; y++) {
      for (let x = 0; x < sx; x++) {
        evalPair(x, y, az, x, y, bz);
      }
    }
  }

  return { penalty, crossings };
}

function solveAxisSplitsDp(
  axisLength: number,
  maxFirstSeg: number,
  maxNextSeg: number,
  planeEvals: ReadonlyArray<PlaneEval | null>,
): { readonly splits: readonly number[]; readonly totalPenalty: number; readonly crossings: readonly TileSeamCrossing[] } {
  if (axisLength <= maxFirstSeg) {
    return { splits: [], totalPenalty: 0, crossings: [] };
  }

  // dpCost[pos] = minimum total cost (seam penalties + split overhead) to cover [0, pos)
  const dpCost = new Array<number>(axisLength + 1).fill(Number.POSITIVE_INFINITY);
  const dpSplits = new Array<number>(axisLength + 1).fill(Number.POSITIVE_INFINITY);
  const dpPrev = new Array<number>(axisLength + 1).fill(-1);
  dpCost[0] = 0;
  dpSplits[0] = 0;

  for (let end = 1; end <= axisLength; end++) {
    // First segment directly from 0 to end
    if (end <= maxFirstSeg) {
      dpCost[end] = 0;
      dpSplits[end] = 0;
      dpPrev[end] = 0;
    }
    // Segment starting at split `start` (1 <= start < end) with length <= maxNextSeg
    const minStart = Math.max(1, end - maxNextSeg);
    for (let start = minStart; start < end; start++) {
      if (!Number.isFinite(dpCost[start]!)) continue;
      const evalPlane = planeEvals[start];
      if (!evalPlane) continue;
      const candCost = dpCost[start]! + evalPlane.penalty + PENALTY_EXTRA_TILE_OVERHEAD;
      const candSplits = dpSplits[start]! + 1;
      if (
        candCost < dpCost[end]! ||
        (candCost === dpCost[end]! && candSplits < dpSplits[end]!)
      ) {
        dpCost[end] = candCost;
        dpSplits[end] = candSplits;
        dpPrev[end] = start;
      }
    }
  }

  if (!Number.isFinite(dpCost[axisLength]!)) {
    throw new Error(`GAMETEST_ARENA_LIMIT_EXCEEDED: unable to partition axis length ${axisLength} within maxTile=${maxNextSeg}`);
  }

  const splits: number[] = [];
  let cur = dpPrev[axisLength]!;
  while (cur > 0) {
    splits.push(cur);
    cur = dpPrev[cur]!;
  }
  splits.reverse();

  let rawPenalty = 0;
  const crossings: TileSeamCrossing[] = [];
  for (const s of splits) {
    const ev = planeEvals[s]!;
    rawPenalty += ev.penalty;
    for (const c of ev.crossings) crossings.push(c);
  }
  return { splits, totalPenalty: rawPenalty, crossings };
}

/**
 * Finds minimum-coupling split planes across X, Y, Z so every tile fits within MC's 48³
 * StructureTemplate limit (reserving 1 Y-block on bottom tiles for the `y=0` stone floor pad)
 * while enforcing sane multi-tile arena budgets (`maxAxis<=192`, `maxVoxels<=512_000`, `maxTiles<=16`).
 */
export function chooseTileSplits(
  ir: CanonicalVoxelIR,
  maxTile = GAMETEST_MAX_SINGLE_TILE,
  budgetOpts?: {
    readonly maxAxis?: number;
    readonly maxVoxels?: number;
    readonly maxTiles?: number;
  },
): TileSplitPlan {
  const { x: sx, y: sy, z: sz } = ir.size;
  if (sx <= 0 || sy <= 0 || sz <= 0) {
    throw new Error(`Invalid build dimensions (${sx}x${sy}x${sz})`);
  }
  const tileLimit = Math.max(4, Math.min(GAMETEST_MAX_SINGLE_TILE, Math.trunc(maxTile)));
  const maxAxis = budgetOpts?.maxAxis ?? GAMETEST_MAX_ARENA_AXIS;
  const maxVoxels = budgetOpts?.maxVoxels ?? GAMETEST_MAX_ARENA_VOXELS;
  const maxTiles = budgetOpts?.maxTiles ?? GAMETEST_MAX_ARENA_TILES;
  const volume = sx * sy * sz;

  if (sx > maxAxis || sy > maxAxis || sz > maxAxis || volume > maxVoxels) {
    throw new Error(
      `GAMETEST_ARENA_LIMIT_EXCEEDED: build (${sx}x${sy}x${sz}, ${volume.toLocaleString("en-US")} voxels) exceeds multi-tile GameTest budget (maxAxis=${maxAxis}, maxVoxels=${maxVoxels.toLocaleString("en-US")}, maxTiles=${maxTiles}). Crop a focused sub-region around the mechanism.`,
    );
  }

  const maxFirstY = Math.max(1, tileLimit - 1); // reserve y=0 stone floor pad on iy===0 tiles
  const minTilesX = Math.ceil(sx / tileLimit);
  const minTilesY = sy <= maxFirstY ? 1 : 1 + Math.ceil((sy - maxFirstY) / tileLimit);
  const minTilesZ = Math.ceil(sz / tileLimit);
  if (minTilesX * minTilesY * minTilesZ > maxTiles) {
    throw new Error(
      `GAMETEST_ARENA_LIMIT_EXCEEDED: build (${sx}x${sy}x${sz}) requires at least ${minTilesX * minTilesY * minTilesZ} tiles (> maxTiles=${maxTiles}). Crop a focused sub-region.`,
    );
  }

  const bePosSet = new Set<string>();
  for (const be of ir.sidecar.blockEntities) {
    bePosSet.add(`${be.pos.x},${be.pos.y},${be.pos.z}`);
  }

  const entityPosSet = new Set<string>();
  const hangingCouplings: Array<{ readonly cell: Vec3; readonly partner: Vec3; readonly detail: string }> = [];
  for (const ent of ir.sidecar.entities) {
    const ap = ent.meta.anchor.pos;
    entityPosSet.add(`${ap.x},${ap.y},${ap.z}`);
    const raw = ent.rawNbt && typeof ent.rawNbt === "object" ? (ent.rawNbt as Record<string, unknown>) : {};
    if (ent.meta.id === "minecraft:painting") {
      let facing: CardinalDir | undefined = ent.meta.facing;
      if (!facing) {
        const fb = clampInt(raw.facing ?? raw.Facing, 0, 3, 0);
        facing = HORIZ_BYTE_TO_DIR[fb]!;
      }
      const cells = getHangingEntityFootprint({
        meta: { ...ent.meta, facing },
        rawNbt: ent.rawNbt,
      });
      const delta = DIR_DELTA[facing];
      for (const c of cells) {
        entityPosSet.add(`${c.x},${c.y},${c.z}`);
        // Back wall behind painting cell
        hangingCouplings.push({
          cell: c,
          partner: { x: c.x - delta[0], y: c.y - delta[1], z: c.z - delta[2] },
          detail: `Painting back-wall support at (${c.x},${c.y},${c.z})`,
        });
      }
      // Painting multi-block footprint integrity (keep all cells of painting in one tile)
      for (let i = 1; i < cells.length; i++) {
        hangingCouplings.push({
          cell: cells[0]!,
          partner: cells[i]!,
          detail: `Painting footprint (${cells[0]!.x},${cells[0]!.y},${cells[0]!.z})..(${cells[i]!.x},${cells[i]!.y},${cells[i]!.z})`,
        });
      }
    } else if (ent.meta.id === "minecraft:item_frame" || ent.meta.id === "minecraft:glow_item_frame") {
      const fb = clampInt(raw.Facing ?? raw.facing, 0, 5, 2);
      const facing = ent.meta.facing ?? FACING3D_BYTE_TO_DIR[fb]!;
      const delta = DIR_DELTA[facing];
      hangingCouplings.push({
        cell: ap,
        partner: { x: ap.x - delta[0], y: ap.y - delta[1], z: ap.z - delta[2] },
        detail: `${ent.meta.id} back-wall support at (${ap.x},${ap.y},${ap.z})`,
      });
    }
  }

  const solveAxis = (axis: "x" | "y" | "z", len: number, maxFirst: number, maxNext: number) => {
    if (len <= maxFirst) return { splits: [] as number[], totalPenalty: 0, crossings: [] as TileSeamCrossing[] };
    const evals: Array<PlaneEval | null> = new Array(len).fill(null);
    for (let s = 1; s < len; s++) {
      evals[s] = evaluateSplitPlane(ir, axis, s, bePosSet, entityPosSet, hangingCouplings);
    }
    return solveAxisSplitsDp(len, maxFirst, maxNext, evals);
  };

  const resX = solveAxis("x", sx, tileLimit, tileLimit);
  const resY = solveAxis("y", sy, maxFirstY, tileLimit);
  const resZ = solveAxis("z", sz, tileLimit, tileLimit);

  const boundsOf = (len: number, splits: readonly number[]): Array<[number, number]> => {
    const out: Array<[number, number]> = [];
    let start = 0;
    for (const s of splits) {
      out.push([start, s]);
      start = s;
    }
    out.push([start, len]);
    return out;
  };

  const segsX = boundsOf(sx, resX.splits);
  const segsY = boundsOf(sy, resY.splits);
  const segsZ = boundsOf(sz, resZ.splits);
  const totalTiles = segsX.length * segsY.length * segsZ.length;
  if (totalTiles > maxTiles) {
    throw new Error(
      `GAMETEST_ARENA_LIMIT_EXCEEDED: optimal tile split produced ${totalTiles} tiles (> maxTiles=${maxTiles}) for (${sx}x${sy}x${sz}).`,
    );
  }

  const tiles: TileSliceBounds[] = [];
  for (let iy = 0; iy < segsY.length; iy++) {
    const [y0, y1] = segsY[iy]!;
    for (let iz = 0; iz < segsZ.length; iz++) {
      const [z0, z1] = segsZ[iz]!;
      for (let ix = 0; ix < segsX.length; ix++) {
        const [x0, x1] = segsX[ix]!;
        tiles.push({
          tileId: `t_${ix}_${iy}_${iz}`,
          gridIndex: { ix, iy, iz },
          min: { x: x0, y: y0, z: z0 },
          max: { x: x1 - 1, y: y1 - 1, z: z1 - 1 },
          size: { x: x1 - x0, y: y1 - y0, z: z1 - z0 },
          hasFloorPad: iy === 0,
        });
      }
    }
  }

  const seamCrossings = [...resX.crossings, ...resY.crossings, ...resZ.crossings];
  const requiresMultiTile = sx > 48 || sy + 2 > 48 || sz + 3 > 48 || totalTiles > 1;
  return {
    splitsX: resX.splits,
    splitsY: resY.splits,
    splitsZ: resZ.splits,
    tiles,
    seamCrossings,
    totalPenalty: resX.totalPenalty + resY.totalPenalty + resZ.totalPenalty,
    requiresMultiTile,
  };
}

/**
 * Computes collision-free disjoint absolute world arena coordinates for every test in a batch:
 * `arenaX = 512 + i * (maxSx + 64)`, `arenaY = 64`, `arenaZ = 512`.
 */
export function computeDisjointArenaLayouts(
  builds: readonly Pick<GameTestBuildSpec, "testId" | "ir">[],
): DisjointArenaLayout[] {
  const maxSx = builds.reduce((acc, b) => Math.max(acc, b.ir.size.x), 0);
  const strideX = maxSx + 64;
  return builds.map((b, i) => {
    const testId = sanitizeId(b.testId);
    const arenaX = 512 + i * strideX;
    const arenaY = 64;
    const arenaZ = 512;
    return {
      testId,
      testIndex: i,
      arenaOrigin: { x: arenaX, y: arenaY, z: arenaZ },
      buildSize: { ...b.ir.size },
      forceloadMin: { x: arenaX - 16, z: arenaZ - 16 },
      forceloadMax: { x: arenaX + b.ir.size.x + 16, z: arenaZ + b.ir.size.z + 16 },
    };
  });
}

// ============================================================================
// Shared Verification & Action Contract Compiler
// ============================================================================

interface CompiledActionContract {
  readonly entryFunctionName: string;
  readonly entryDelayTicks: number;
  readonly functions: Readonly<Record<string, string>>;
  readonly totalPlannedTicks: number;
  readonly totalChecks: number;
}

function getSupportCoordForFaceBlock(pos: Vec3, spec: BlockStateSpec): Vec3 | null {
  const face = spec.properties.face;
  const facing = spec.properties.facing;
  if (face === "floor") return { x: pos.x, y: pos.y - 1, z: pos.z };
  if (face === "ceiling") return { x: pos.x, y: pos.y + 1, z: pos.z };
  if (face === "wall" && isCardinalDir(facing)) {
    const d = DIR_DELTA[facing];
    return { x: pos.x - d[0], y: pos.y - d[1], z: pos.z - d[2] };
  }
  return null;
}

function assertValidIntCoord(pos: Vec3, context: string): Vec3 {
  if (!Number.isInteger(pos.x) || !Number.isInteger(pos.y) || !Number.isInteger(pos.z)) {
    throw new Error(`GAMETEST_INVALID_COORD(${context}): expected integer coords, got (${pos.x},${pos.y},${pos.z})`);
  }
  return pos;
}

function buildBaselineVerificationLines(params: {
  readonly testId: string;
  readonly ir: CanonicalVoxelIR;
  readonly spec: GameTestBuildSpec;
  readonly rel: (bx: number, by: number, bz: number) => string;
  readonly itemBoxOriginRel: string;
  readonly entityBoxOriginRel: string;
  readonly errPlayer: string;
  readonly cntPlayer: string;
  readonly entityCountByType: ReadonlyMap<string, number>;
}): { readonly lines: string[]; readonly totalChecks: number } {
  const { testId, ir, spec, rel, itemBoxOriginRel, entityBoxOriginRel, errPlayer, cntPlayer, entityCountByType } = params;
  const { x: sx, y: sy, z: sz } = ir.size;
  const lines: string[] = [];
  let totalChecks = 0;

  // 1. Assert ZERO dropped items inside build volume (+2 margin)
  lines.push(
    `execute positioned ${itemBoxOriginRel} if entity @e[type=minecraft:item,dx=${sx + 4},dy=${sy + 4},dz=${sz + 4}] run say [RB-FAIL:${testId}] popped_item_entity_detected`,
  );
  lines.push(
    `execute positioned ${itemBoxOriginRel} if entity @e[type=minecraft:item,dx=${sx + 4},dy=${sy + 4},dz=${sz + 4}] run scoreboard players add ${errPlayer} rb_err 1`,
  );
  totalChecks++;

  // 2. Assert every BlockEntity still present & non-empty (exact NBT schema, hopper/furnace exemptions)
  for (const be of ir.sidecar.blockEntities) {
    const { x, y, z } = be.pos;
    if (x < 0 || y < 0 || z < 0 || x >= sx || y >= sy || z >= sz) continue;
    const idx = voxelIndex(x, y, z, ir.size);
    const blkSpec = ir.presence[idx] === VoxelPresence.BLOCK ? ir.palette[ir.paletteIndices[idx]!]! : null;
    const blkId = blkSpec?.blockId ?? null;
    if (!blkId || !STRICT_MC_ID_RE.test(blkId)) continue;
    lines.push(`execute unless block ${rel(x, y, z)} ${blkId} run say [RB-FAIL:${testId}] missing_be_${x}_${y}_${z}_${blkId}`);
    lines.push(`execute unless block ${rel(x, y, z)} ${blkId} run scoreboard players add ${errPlayer} rb_err 1`);
    totalChecks++;
    if (be.meta.isNonEmpty && !DECORATIVE_CONTROL_STRIP_BE_IDS.has(blkId)) {
      const rawBe = be.rawNbt as Record<string, unknown> | undefined;
      const rawItems = rawBe?.Items;
      const hasBelowActiveHopper = (() => {
        if (y <= 0) return false;
        const bIdx = voxelIndex(x, y - 1, z, ir.size);
        if (ir.presence[bIdx] !== VoxelPresence.BLOCK) return false;
        const bSpec = ir.palette[ir.paletteIndices[bIdx]!]!;
        return bSpec.blockId === "minecraft:hopper" && bSpec.properties.enabled !== "false";
      })();
      const isDynamicInventory =
        blkId === "minecraft:hopper" ||
        hasBelowActiveHopper ||
        ((blkId === "minecraft:furnace" || blkId === "minecraft:blast_furnace" || blkId === "minecraft:smoker") &&
          blkSpec?.properties.lit === "true");

      if (Array.isArray(rawItems) && rawItems.length > 0) {
        if (!isDynamicInventory) {
          lines.push(`execute unless data block ${rel(x, y, z)} Items[0] run say [RB-FAIL:${testId}] empty_container_${x}_${y}_${z}`);
          lines.push(`execute unless data block ${rel(x, y, z)} Items[0] run scoreboard players add ${errPlayer} rb_err 1`);
          totalChecks++;
          if (rawItems.length > 1) {
            lines.push(
              `execute unless data block ${rel(x, y, z)} Items[${rawItems.length - 1}] run say [RB-FAIL:${testId}] container_slot_loss_${x}_${y}_${z}_expected_${rawItems.length}`,
            );
            lines.push(
              `execute unless data block ${rel(x, y, z)} Items[${rawItems.length - 1}] run scoreboard players add ${errPlayer} rb_err 1`,
            );
            totalChecks++;
          }
        }
      } else if (rawBe?.Book && typeof rawBe.Book === "object") {
        lines.push(`execute unless data block ${rel(x, y, z)} Book run say [RB-FAIL:${testId}] missing_lectern_book_${x}_${y}_${z}`);
        lines.push(`execute unless data block ${rel(x, y, z)} Book run scoreboard players add ${errPlayer} rb_err 1`);
        totalChecks++;
      } else if (rawBe?.RecordItem && typeof rawBe.RecordItem === "object") {
        lines.push(`execute unless data block ${rel(x, y, z)} RecordItem run say [RB-FAIL:${testId}] missing_jukebox_record_${x}_${y}_${z}`);
        lines.push(`execute unless data block ${rel(x, y, z)} RecordItem run scoreboard players add ${errPlayer} rb_err 1`);
        totalChecks++;
      } else if (rawBe?.item && typeof rawBe.item === "object") {
        lines.push(`execute unless data block ${rel(x, y, z)} item run say [RB-FAIL:${testId}] missing_single_item_${x}_${y}_${z}`);
        lines.push(`execute unless data block ${rel(x, y, z)} item run scoreboard players add ${errPlayer} rb_err 1`);
        totalChecks++;
      }
    }
  }

  // 3. Assert exact entity counts per entity type
  for (const [entId, expectedCount] of entityCountByType.entries()) {
    if (!STRICT_MC_ID_RE.test(entId)) continue;
    lines.push(
      `execute positioned ${entityBoxOriginRel} store result score ${cntPlayer} rb_err if entity @e[type=${entId},dx=${sx + 2},dy=${sy + 2},dz=${sz + 2}]`,
    );
    lines.push(
      `execute unless score ${cntPlayer} rb_err matches ${expectedCount}.. run say [RB-FAIL:${testId}] entity_count_drop_${entId}_expected_${expectedCount}`,
    );
    lines.push(
      `execute unless score ${cntPlayer} rb_err matches ${expectedCount}.. run scoreboard players add ${errPlayer} rb_err 1`,
    );
    totalChecks++;
  }

  // 4. Assert ALL redstone components & explicitly asserted blocks survived
  const criticalStatePropKeys = new Set(["facing", "delay", "mode", "type", "axis"]);
  for (let y = 0; y < sy; y++) {
    for (let z = 0; z < sz; z++) {
      for (let x = 0; x < sx; x++) {
        const i = voxelIndex(x, y, z, ir.size);
        if (ir.presence[i] !== VoxelPresence.BLOCK) continue;
        const st = ir.palette[ir.paletteIndices[i]!]!;
        if (!isRedstoneComponent(st.blockId)) continue;
        if (st.blockId === "minecraft:moving_piston" || st.blockId === "minecraft:piston_head") continue;
        const keptProps: Record<string, string> = {};
        for (const [k, v] of Object.entries(st.properties)) {
          if (criticalStatePropKeys.has(k)) keptProps[k] = v;
        }
        const useProps = !st.blockId.endsWith("_wire") && !st.blockId.endsWith("_rail");
        const stateSelector = formatValidatedBlockSelector(st.blockId, useProps ? keptProps : undefined, `redstone(${x},${y},${z})`);
        lines.push(`execute unless block ${rel(x, y, z)} ${stateSelector} run say [RB-FAIL:${testId}] redstone_lost_${x}_${y}_${z}_${st.blockId}`);
        lines.push(`execute unless block ${rel(x, y, z)} ${stateSelector} run scoreboard players add ${errPlayer} rb_err 1`);
        totalChecks++;
      }
    }
  }
  for (const a of spec.assertBlocks ?? []) {
    const pos = assertValidIntCoord(a, `assertBlocks(${testId})`);
    const cleanId = assertStrictMcId(a.blockId, `assertBlocks(${testId})`);
    lines.push(`execute unless block ${rel(pos.x, pos.y, pos.z)} ${cleanId} run say [RB-FAIL:${testId}] reskin_lost_${pos.x}_${pos.y}_${pos.z}_${cleanId}`);
    lines.push(`execute unless block ${rel(pos.x, pos.y, pos.z)} ${cleanId} run scoreboard players add ${errPlayer} rb_err 1`);
    totalChecks++;
  }

  return { lines, totalChecks };
}

function compileActionContract(params: {
  readonly testId: string;
  readonly ir: CanonicalVoxelIR;
  readonly spec: GameTestBuildSpec;
  readonly contract: RedstoneActionContract;
  readonly buildMarkerTag: string;
  readonly harnessMarkerTag: string;
  readonly rel: (bx: number, by: number, bz: number) => string;
  readonly itemBoxOriginRel: string;
  readonly entityBoxOriginRel: string;
  readonly errPlayer: string;
  readonly cntPlayer: string;
  readonly togPlayer: string;
  readonly entityCountByType: ReadonlyMap<string, number>;
  readonly acceptTriggerCmd: string;
  readonly failTriggerCmd: string;
  readonly cleanupBeforeFinishCmd?: string;
  readonly minSettleTicks?: number;
}): CompiledActionContract {
  const {
    testId,
    ir,
    spec,
    contract,
    buildMarkerTag,
    harnessMarkerTag,
    rel,
    itemBoxOriginRel,
    entityBoxOriginRel,
    errPlayer,
    cntPlayer,
    togPlayer,
    entityCountByType,
    acceptTriggerCmd,
    failTriggerCmd,
    cleanupBeforeFinishCmd,
    minSettleTicks = 1,
  } = params;

  const minSettle = clampInt(minSettleTicks, 1, 600, 1);
  const settleTicks = clampInt(contract.settleTicks ?? 25, minSettle, 600, Math.max(25, minSettle));
  const { x: sx, y: sy, z: sz } = ir.size;
  const bePosSet = new Set(ir.sidecar.blockEntities.map((be) => `${be.pos.x},${be.pos.y},${be.pos.z}`));
  const key = scoreKeyForTestId(testId);

  const functions: Record<string, string> = {};
  const phases: Array<{ readonly tick: number; readonly bodyLines: string[]; readonly directLines: string[] }> = [];
  let cursorTick = settleTicks;
  let maxScheduledTick = settleTicks;
  let totalChecks = 0;

  const ensurePhase = (tick: number) => {
    const existing = phases.find((p) => p.tick === tick);
    if (existing) return existing;
    const created = { tick, bodyLines: [] as string[], directLines: [] as string[] };
    phases.push(created);
    return created;
  };

  const emitSupportRefresh = (phaseBody: string[], supportCoord: Vec3 | null, guardBlockId: string, originPos: Vec3) => {
    if (!supportCoord) return;
    const supSpec = blockSpecAt(ir, supportCoord.x, supportCoord.y, supportCoord.z);
    if (!supSpec) return;
    if (bePosSet.has(`${supportCoord.x},${supportCoord.y},${supportCoord.z}`)) return;
    const supSelector = formatValidatedBlockSelector(supSpec.blockId, supSpec.properties, `support(${supportCoord.x},${supportCoord.y},${supportCoord.z})`);
    const tmpBlock = supSpec.blockId === "minecraft:stone" ? "minecraft:cobblestone" : "minecraft:stone";
    phaseBody.push(`execute if block ${rel(originPos.x, originPos.y, originPos.z)} ${guardBlockId} run setblock ${rel(supportCoord.x, supportCoord.y, supportCoord.z)} ${tmpBlock} replace`);
    phaseBody.push(`execute if block ${rel(originPos.x, originPos.y, originPos.z)} ${guardBlockId} run setblock ${rel(supportCoord.x, supportCoord.y, supportCoord.z)} ${supSelector} replace`);
  };

  for (let stepIdx = 0; stepIdx < contract.steps.length; stepIdx++) {
    const step = contract.steps[stepIdx]!;
    const safeLabel = sanitizeId(step.label ?? `${step.kind}_${stepIdx}`).slice(0, 48);

    switch (step.kind) {
      case "wait_ticks": {
        if (!Number.isInteger(step.ticks) || step.ticks < 1 || step.ticks > 1200) {
          throw new Error(`GAMETEST_INVALID_CONTRACT(${testId}): wait_ticks must be an integer in 1..1200, got ${step.ticks}`);
        }
        cursorTick += step.ticks;
        if (cursorTick > maxScheduledTick) maxScheduledTick = cursorTick;
        break;
      }

      case "toggle_lever": {
        const pos = assertValidIntCoord(step.pos, `toggle_lever[${stepIdx}]`);
        const phase = ensurePhase(cursorTick);
        const leverSpec = blockSpecAt(ir, pos.x, pos.y, pos.z);
        if (!leverSpec || leverSpec.blockId !== "minecraft:lever") {
          phase.bodyLines.push(`say [RB-ASSERT:${testId}:${safeLabel}:fail]`);
          phase.bodyLines.push(`say [RB-FAIL:${testId}] toggle_lever_missing_${safeLabel}_${pos.x}_${pos.y}_${pos.z}`);
          phase.bodyLines.push(`scoreboard players add ${errPlayer} rb_err 1`);
          totalChecks++;
          break;
        }
        const leverFace = leverSpec.properties.face ?? "wall";
        const leverFacing = leverSpec.properties.facing ?? "north";
        const leverOn = formatValidatedBlockSelector("minecraft:lever", { face: leverFace, facing: leverFacing, powered: "true" }, `toggle_lever_on[${stepIdx}]`);
        const leverOff = formatValidatedBlockSelector("minecraft:lever", { face: leverFace, facing: leverFacing, powered: "false" }, `toggle_lever_off[${stepIdx}]`);
        const coord = rel(pos.x, pos.y, pos.z);

        // Fail loudly if the lever popped off before we tried to toggle it
        phase.bodyLines.push(`execute unless block ${coord} minecraft:lever run say [RB-ASSERT:${testId}:${safeLabel}:fail]`);
        phase.bodyLines.push(`execute unless block ${coord} minecraft:lever run say [RB-FAIL:${testId}] toggle_lever_popped_${safeLabel}_${pos.x}_${pos.y}_${pos.z}`);
        phase.bodyLines.push(`execute unless block ${coord} minecraft:lever run scoreboard players add ${errPlayer} rb_err 1`);
        totalChecks++;

        if (typeof step.targetPowered === "boolean") {
          const targetSel = step.targetPowered ? leverOn : leverOff;
          phase.bodyLines.push(`execute if block ${coord} minecraft:lever run setblock ${coord} ${targetSel} replace`);
        } else {
          phase.bodyLines.push(`scoreboard players set ${togPlayer} rb_err 0`);
          phase.bodyLines.push(`execute if block ${coord} minecraft:lever[powered=true] run scoreboard players set ${togPlayer} rb_err 1`);
          phase.bodyLines.push(`execute if block ${coord} minecraft:lever if score ${togPlayer} rb_err matches 0 run setblock ${coord} ${leverOn} replace`);
          phase.bodyLines.push(`execute if block ${coord} minecraft:lever if score ${togPlayer} rb_err matches 1 run setblock ${coord} ${leverOff} replace`);
        }
        emitSupportRefresh(phase.bodyLines, getSupportCoordForFaceBlock(pos, leverSpec), "minecraft:lever", pos);
        break;
      }

      case "press_button": {
        const pos = assertValidIntCoord(step.pos, `press_button[${stepIdx}]`);
        const phase = ensurePhase(cursorTick);
        const btnSpec = blockSpecAt(ir, pos.x, pos.y, pos.z);
        if (!btnSpec || !btnSpec.blockId.endsWith("_button")) {
          phase.bodyLines.push(`say [RB-ASSERT:${testId}:${safeLabel}:fail]`);
          phase.bodyLines.push(`say [RB-FAIL:${testId}] press_button_missing_${safeLabel}_${pos.x}_${pos.y}_${pos.z}`);
          phase.bodyLines.push(`scoreboard players add ${errPlayer} rb_err 1`);
          totalChecks++;
          break;
        }
        const defaultPulse =
          btnSpec.blockId === "minecraft:stone_button" || btnSpec.blockId === "minecraft:polished_blackstone_button" ? 20 : 30;
        const pulseTicks = step.pulseTicks !== undefined ? step.pulseTicks : defaultPulse;
        if (!Number.isInteger(pulseTicks) || pulseTicks < 1 || pulseTicks > 200) {
          throw new Error(`GAMETEST_INVALID_CONTRACT(${testId}): press_button.pulseTicks must be integer 1..200`);
        }
        const btnFace = btnSpec.properties.face ?? "wall";
        const btnFacing = btnSpec.properties.facing ?? "north";
        const btnOn = formatValidatedBlockSelector(btnSpec.blockId, { face: btnFace, facing: btnFacing, powered: "true" }, `press_button_on[${stepIdx}]`);
        const btnOff = formatValidatedBlockSelector(btnSpec.blockId, { face: btnFace, facing: btnFacing, powered: "false" }, `press_button_off[${stepIdx}]`);
        const coord = rel(pos.x, pos.y, pos.z);
        const supCoord = getSupportCoordForFaceBlock(pos, btnSpec);

        phase.bodyLines.push(`execute unless block ${coord} ${btnSpec.blockId} run say [RB-ASSERT:${testId}:${safeLabel}:fail]`);
        phase.bodyLines.push(`execute unless block ${coord} ${btnSpec.blockId} run say [RB-FAIL:${testId}] press_button_popped_${safeLabel}_${pos.x}_${pos.y}_${pos.z}`);
        phase.bodyLines.push(`execute unless block ${coord} ${btnSpec.blockId} run scoreboard players add ${errPlayer} rb_err 1`);
        totalChecks++;
        phase.bodyLines.push(`execute if block ${coord} ${btnSpec.blockId} run setblock ${coord} ${btnOn} replace`);
        emitSupportRefresh(phase.bodyLines, supCoord, btnSpec.blockId, pos);

        // Schedule deterministic button release after pulseTicks
        const relFnName = `act_${testId}_btnrel_${stepIdx}`;
        const relBodyName = `${relFnName}_b`;
        const relBodyLines: string[] = [
          `execute if block ${coord} ${btnSpec.blockId} run setblock ${coord} ${btnOff} replace`,
        ];
        emitSupportRefresh(relBodyLines, supCoord, btnSpec.blockId, pos);
        functions[relBodyName] = relBodyLines.join("\n") + "\n";
        functions[relFnName] = `execute at @e[type=minecraft:marker,tag=${buildMarkerTag},limit=1] run function renoblock:${relBodyName}\n`;
        phase.directLines.push(`schedule function renoblock:${relFnName} ${pulseTicks}t append`);
        maxScheduledTick = Math.max(maxScheduledTick, cursorTick + pulseTicks);
        break;
      }

      case "assert_block": {
        const pos = assertValidIntCoord(step.pos, `assert_block[${stepIdx}]`);
        const selector = formatValidatedBlockSelector(step.blockId, step.properties, `assert_block[${stepIdx}]`);
        const phase = ensurePhase(cursorTick);
        const condOk = step.negate ? "unless" : "if";
        const condFail = step.negate ? "if" : "unless";
        phase.bodyLines.push(
          `execute ${condOk} block ${rel(pos.x, pos.y, pos.z)} ${selector} run say [RB-ASSERT:${testId}:${safeLabel}:ok]`,
        );
        phase.bodyLines.push(
          `execute ${condFail} block ${rel(pos.x, pos.y, pos.z)} ${selector} run say [RB-ASSERT:${testId}:${safeLabel}:fail]`,
        );
        phase.bodyLines.push(
          `execute ${condFail} block ${rel(pos.x, pos.y, pos.z)} ${selector} run say [RB-FAIL:${testId}] assert_block_failed_${safeLabel}_${pos.x}_${pos.y}_${pos.z}`,
        );
        phase.bodyLines.push(
          `execute ${condFail} block ${rel(pos.x, pos.y, pos.z)} ${selector} run scoreboard players add ${errPlayer} rb_err 1`,
        );
        totalChecks++;
        break;
      }

      case "poll_every_tick": {
        const pos = assertValidIntCoord(step.pos, `poll_every_tick[${stepIdx}]`);
        if (!Number.isInteger(step.durationTicks) || step.durationTicks < 1 || step.durationTicks > 600) {
          throw new Error(`GAMETEST_INVALID_CONTRACT(${testId}): poll_every_tick.durationTicks must be integer 1..600`);
        }
        const minHits = step.minHits ?? 1;
        const maxHits = step.maxHits;
        if (!Number.isInteger(minHits) || minHits < 0 || minHits > step.durationTicks) {
          throw new Error(`GAMETEST_INVALID_CONTRACT(${testId}): poll_every_tick.minHits out of range`);
        }
        if (maxHits !== undefined && (!Number.isInteger(maxHits) || maxHits < minHits)) {
          throw new Error(`GAMETEST_INVALID_CONTRACT(${testId}): poll_every_tick.maxHits must be >= minHits`);
        }
        const selector = formatValidatedBlockSelector(step.blockId, step.properties, `poll_every_tick[${stepIdx}]`);
        const pollPlayer = `#p_${key}_${stepIdx}`;
        const pollFnName = `act_${testId}_poll_${stepIdx}`;
        const pollBodyName = `${pollFnName}_b`;
        const evalFnName = `act_${testId}_peval_${stepIdx}`;
        const cond = step.negate ? "unless" : "if";
        const evalOffset = step.durationTicks + 1;
        const evalTick = cursorTick + evalOffset;

        functions[pollBodyName] = `execute ${cond} block ${rel(pos.x, pos.y, pos.z)} ${selector} run scoreboard players add ${pollPlayer} rb_err 1\n`;
        functions[pollFnName] = `execute at @e[type=minecraft:marker,tag=${buildMarkerTag},limit=1] run function renoblock:${pollBodyName}\n`;

        const rangeExpr =
          maxHits !== undefined
            ? minHits === maxHits
              ? `${minHits}`
              : `${minHits}..${maxHits}`
            : `${minHits}..`;
        functions[evalFnName] = [
          `say [RB-TICK:${testId}:${evalTick}]`,
          `execute if score ${pollPlayer} rb_err matches ${rangeExpr} run say [RB-ASSERT:${testId}:${safeLabel}:ok]`,
          `execute unless score ${pollPlayer} rb_err matches ${rangeExpr} run say [RB-ASSERT:${testId}:${safeLabel}:fail]`,
          `execute unless score ${pollPlayer} rb_err matches ${rangeExpr} run say [RB-FAIL:${testId}] poll_failed_${safeLabel}_${pos.x}_${pos.y}_${pos.z}_expected_${rangeExpr}`,
          `execute unless score ${pollPlayer} rb_err matches ${rangeExpr} run scoreboard players add ${errPlayer} rb_err 1`,
        ].join("\n") + "\n";

        const phase = ensurePhase(cursorTick);
        phase.directLines.push(`scoreboard players set ${pollPlayer} rb_err 0`);
        for (let t = 1; t <= step.durationTicks; t++) {
          phase.directLines.push(`schedule function renoblock:${pollFnName} ${t}t append`);
        }
        // Evaluate 1 tick after the final poll tick so all 1..durationTicks polls have completed!
        phase.directLines.push(`schedule function renoblock:${evalFnName} ${evalOffset}t append`);
        maxScheduledTick = Math.max(maxScheduledTick, evalTick);
        if (!step.concurrent) {
          cursorTick += evalOffset;
        }
        totalChecks++;
        break;
      }

      case "assert_no_dropped_items": {
        const phase = ensurePhase(cursorTick);
        phase.bodyLines.push(
          `execute positioned ${itemBoxOriginRel} unless entity @e[type=minecraft:item,dx=${sx + 4},dy=${sy + 4},dz=${sz + 4}] run say [RB-ASSERT:${testId}:${safeLabel}:ok]`,
        );
        phase.bodyLines.push(
          `execute positioned ${itemBoxOriginRel} if entity @e[type=minecraft:item,dx=${sx + 4},dy=${sy + 4},dz=${sz + 4}] run say [RB-ASSERT:${testId}:${safeLabel}:fail]`,
        );
        phase.bodyLines.push(
          `execute positioned ${itemBoxOriginRel} if entity @e[type=minecraft:item,dx=${sx + 4},dy=${sy + 4},dz=${sz + 4}] run say [RB-FAIL:${testId}] popped_item_detected_${safeLabel}`,
        );
        phase.bodyLines.push(
          `execute positioned ${itemBoxOriginRel} if entity @e[type=minecraft:item,dx=${sx + 4},dy=${sy + 4},dz=${sz + 4}] run scoreboard players add ${errPlayer} rb_err 1`,
        );
        totalChecks++;
        break;
      }

      case "assert_entity_count": {
        const entId = assertStrictMcId(step.entityId, `assert_entity_count[${stepIdx}]`);
        if (!Number.isInteger(step.minCount) || step.minCount < 0) {
          throw new Error(`GAMETEST_INVALID_CONTRACT(${testId}): assert_entity_count.minCount must be integer >= 0`);
        }
        if (step.maxCount !== undefined && (!Number.isInteger(step.maxCount) || step.maxCount < step.minCount)) {
          throw new Error(`GAMETEST_INVALID_CONTRACT(${testId}): assert_entity_count.maxCount must be >= minCount`);
        }
        const rangeExpr =
          step.maxCount !== undefined
            ? step.minCount === step.maxCount
              ? `${step.minCount}`
              : `${step.minCount}..${step.maxCount}`
            : `${step.minCount}..`;
        const phase = ensurePhase(cursorTick);
        phase.bodyLines.push(
          `execute positioned ${entityBoxOriginRel} store result score ${cntPlayer} rb_err if entity @e[type=${entId},dx=${sx + 2},dy=${sy + 2},dz=${sz + 2}]`,
        );
        phase.bodyLines.push(
          `execute if score ${cntPlayer} rb_err matches ${rangeExpr} run say [RB-ASSERT:${testId}:${safeLabel}:ok]`,
        );
        phase.bodyLines.push(
          `execute unless score ${cntPlayer} rb_err matches ${rangeExpr} run say [RB-ASSERT:${testId}:${safeLabel}:fail]`,
        );
        phase.bodyLines.push(
          `execute unless score ${cntPlayer} rb_err matches ${rangeExpr} run say [RB-FAIL:${testId}] entity_count_failed_${safeLabel}_${entId}_expected_${rangeExpr}`,
        );
        phase.bodyLines.push(
          `execute unless score ${cntPlayer} rb_err matches ${rangeExpr} run scoreboard players add ${errPlayer} rb_err 1`,
        );
        totalChecks++;
        break;
      }

      case "assert_container_non_empty": {
        const pos = assertValidIntCoord(step.pos, `assert_container_non_empty[${stepIdx}]`);
        const minSlots = step.minSlots ?? 1;
        if (!Number.isInteger(minSlots) || minSlots < 1 || minSlots > 54) {
          throw new Error(`GAMETEST_INVALID_CONTRACT(${testId}): assert_container_non_empty.minSlots must be integer 1..54`);
        }
        const blk = blockSpecAt(ir, pos.x, pos.y, pos.z);
        const nbtPath =
          blk?.blockId === "minecraft:lectern"
            ? "Book"
            : blk?.blockId === "minecraft:jukebox"
              ? "RecordItem"
              : blk?.blockId === "minecraft:decorated_pot"
                ? "item"
                : `Items[${minSlots - 1}]`;
        const phase = ensurePhase(cursorTick);
        phase.bodyLines.push(
          `execute if data block ${rel(pos.x, pos.y, pos.z)} ${nbtPath} run say [RB-ASSERT:${testId}:${safeLabel}:ok]`,
        );
        phase.bodyLines.push(
          `execute unless data block ${rel(pos.x, pos.y, pos.z)} ${nbtPath} run say [RB-ASSERT:${testId}:${safeLabel}:fail]`,
        );
        phase.bodyLines.push(
          `execute unless data block ${rel(pos.x, pos.y, pos.z)} ${nbtPath} run say [RB-FAIL:${testId}] container_empty_${safeLabel}_${pos.x}_${pos.y}_${pos.z}`,
        );
        phase.bodyLines.push(
          `execute unless data block ${rel(pos.x, pos.y, pos.z)} ${nbtPath} run scoreboard players add ${errPlayer} rb_err 1`,
        );
        totalChecks++;
        break;
      }

      default: {
        const exhaustive: never = step;
        throw new Error(`GAMETEST_INVALID_CONTRACT(${testId}): unsupported step kind "${String((exhaustive as { kind?: unknown }).kind)}"`);
      }
    }
  }

  // Optional baseline retention pass at end of contract
  if (contract.runBaselineRetentionChecks) {
    const endPhase = ensurePhase(Math.max(cursorTick, maxScheduledTick));
    const baseSnapPlayer = `#b_${key}`;
    const baseVer = buildBaselineVerificationLines({
      testId,
      ir,
      spec,
      rel,
      itemBoxOriginRel,
      entityBoxOriginRel,
      errPlayer,
      cntPlayer,
      entityCountByType,
    });
    endPhase.bodyLines.push(`scoreboard players operation ${baseSnapPlayer} rb_err = ${errPlayer} rb_err`);
    endPhase.bodyLines.push(...baseVer.lines);
    endPhase.bodyLines.push(
      `execute if score ${errPlayer} rb_err = ${baseSnapPlayer} rb_err run say [RB-ASSERT:${testId}:baseline_retention:ok]`,
    );
    endPhase.bodyLines.push(
      `execute unless score ${errPlayer} rb_err = ${baseSnapPlayer} rb_err run say [RB-ASSERT:${testId}:baseline_retention:fail]`,
    );
    totalChecks += baseVer.totalChecks;
  }

  // Ensure phases are sorted by tick and add a final finish phase strictly AFTER maxScheduledTick
  phases.sort((a, b) => a.tick - b.tick);
  const finishTick = Math.max(cursorTick, maxScheduledTick) + 1;
  if (finishTick > 2400) {
    throw new Error(`GAMETEST_INVALID_CONTRACT(${testId}): total contract duration (${finishTick} ticks) exceeds 2400-tick safety cap`);
  }

  const finishFnName = `act_${testId}_finish`;
  const finishLines: string[] = [
    `say [RB-TICK:${testId}:${finishTick}]`,
    `execute unless entity @e[type=minecraft:marker,tag=${buildMarkerTag}] run say [RB-ASSERT:${testId}:build_marker_present:fail]`,
    `execute unless entity @e[type=minecraft:marker,tag=${buildMarkerTag}] run say [RB-FAIL:${testId}] missing_build_marker`,
    `execute unless entity @e[type=minecraft:marker,tag=${buildMarkerTag}] run scoreboard players add ${errPlayer} rb_err 1`,
  ];
  if (cleanupBeforeFinishCmd) finishLines.push(cleanupBeforeFinishCmd);
  finishLines.push(
    `execute if score ${errPlayer} rb_err matches 0 at @e[type=minecraft:marker,tag=${harnessMarkerTag},limit=1] run ${acceptTriggerCmd}`,
  );
  finishLines.push(
    `execute unless score ${errPlayer} rb_err matches 0 at @e[type=minecraft:marker,tag=${harnessMarkerTag},limit=1] run ${failTriggerCmd}`,
  );
  functions[finishFnName] = finishLines.join("\n") + "\n";

  if (phases.length === 0) {
    return {
      entryFunctionName: finishFnName,
      entryDelayTicks: finishTick,
      functions,
      totalPlannedTicks: finishTick,
      totalChecks,
    };
  }

  for (let i = 0; i < phases.length; i++) {
    const ph = phases[i]!;
    const fnName = `act_${testId}_p${i}`;
    const bodyFnName = `${fnName}_b`;
    const fnLines: string[] = [`say [RB-TICK:${testId}:${ph.tick}]`];
    if (ph.bodyLines.length > 0) {
      functions[bodyFnName] = ph.bodyLines.join("\n") + "\n";
      fnLines.push(`execute at @e[type=minecraft:marker,tag=${buildMarkerTag},limit=1] run function renoblock:${bodyFnName}`);
    }
    fnLines.push(...ph.directLines);
    const nextTick = i + 1 < phases.length ? phases[i + 1]!.tick : finishTick;
    const nextFn = i + 1 < phases.length ? `act_${testId}_p${i + 1}` : finishFnName;
    const delta = Math.max(1, nextTick - ph.tick);
    fnLines.push(`schedule function renoblock:${nextFn} ${delta}t append`);
    functions[fnName] = fnLines.join("\n") + "\n";
  }

  return {
    entryFunctionName: `act_${testId}_p0`,
    entryDelayTicks: phases[0]!.tick,
    functions,
    totalPlannedTicks: finishTick,
    totalChecks,
  };
}

// ============================================================================
// Single-Template Fast Path (Backwards-Compatible <= 48x46x45)
// ============================================================================

/**
 * Exports a `CanonicalVoxelIR` into a vanilla MC 1.21.11 Structure Template `.nbt` (gzipped)
 * plus companion `.mcfunction` files asserting zero popped items, 100% container & item retention,
 * 100% entity retention, and 100% redstone/asserted-block retention (or declarative `actionContract`).
 */
export async function buildGameTestStructureAndFunction(
  spec: GameTestBuildSpec,
  setupTicks = 200,
): Promise<{
  readonly testId: string;
  readonly structureNbtGzip: Uint8Array;
  readonly setupMcfunction: string;
  readonly tick200Mcfunction: string;
  readonly verifyMcfunction: string;
  readonly extraFunctions: Readonly<Record<string, string>>;
  readonly requiredMaxTicks: number;
  readonly totalChecks: number;
}> {
  const testId = sanitizeId(spec.testId);
  const { ir } = spec;
  assertVersionCapability(ir.dataVersion, "liveActionVerify", `gametest(${testId})`);
  assertNoUntrustedControlBlocks(ir, testId);

  const { x: sx, y: sy, z: sz } = ir.size;
  if (sx > 48 || sy + 2 > 48 || sz + 3 > 48) {
    throw new Error(
      `Structure ${testId} (${sx}x${sy}x${sz}) exceeds MC 48x46x45 single-template limit; use buildMultiTileGameTestArtifacts() or runHeadlessGameTests() for automatic multi-tile splitting.`,
    );
  }

  // Layout inside structure:
  // - y=0: solid stone test pad underneath (0..sx-1, 0, 0..sz-1) + harness pad (0..3, 0, sz+1)
  // - y=1..sy: exact renovated build at (0..sx-1, 1..sy, 0..sz-1)
  // - (0,1,sz+1)=test_block[start], (1,1,sz+1)=command_block, (2,1,sz+1)=air, (3,1,sz+1)=test_block[accept],
  //   (1,2,sz+1)=air, (1,3,sz+1)=test_block[fail]
  const outSx = Math.max(sx, 4);
  const outSy = Math.max(sy + 1, 4);
  const outSz = sz + 2;
  const harnessZ = sz + 1;
  const cmdX = 1;
  const cmdY = 1;
  const cmdZ = harnessZ;

  const palette: Array<{ Name: string; Properties?: Record<string, string> }> = [];
  const pMap = new Map<string, number>();
  const addPalette = (name: string, props?: Record<string, string>): number => {
    const sortedKeys = props ? Object.keys(props).sort() : [];
    const key = sortedKeys.length > 0 ? `${name}[${sortedKeys.map((k) => `${k}=${props![k]}`).join(",")}]` : name;
    const existing = pMap.get(key);
    if (existing !== undefined) return existing;
    const idx = palette.length;
    const entry: { Name: string; Properties?: Record<string, string> } = { Name: name };
    if (sortedKeys.length > 0) {
      const cleanProps: Record<string, string> = {};
      for (const k of sortedKeys) cleanProps[k] = String(props![k]);
      entry.Properties = cleanProps;
    }
    palette.push(entry);
    pMap.set(key, idx);
    return idx;
  };

  const stoneState = addPalette("minecraft:stone");
  const startState = addPalette("minecraft:test_block", { mode: "start" });
  const acceptState = addPalette("minecraft:test_block", { mode: "accept" });
  const failState = addPalette("minecraft:test_block", { mode: "fail" });
  const cmdState = addPalette("minecraft:command_block", { conditional: "false", facing: "east" });

  const beMap = new Map<string, Record<string, unknown>>();
  for (const be of ir.sidecar.blockEntities) {
    beMap.set(`${be.pos.x},${be.pos.y},${be.pos.z}`, stripRawBeCoords(be.rawNbt as Record<string, unknown>));
  }

  const blocks: Array<{ pos: [Int32, Int32, Int32]; state: Int32; nbt?: Record<string, unknown> }> = [];
  for (let z = 0; z < sz; z++) {
    for (let x = 0; x < sx; x++) {
      blocks.push({ pos: [new Int32(x), new Int32(0), new Int32(z)], state: new Int32(stoneState) });
    }
  }
  for (let x = 0; x < 4; x++) {
    blocks.push({ pos: [new Int32(x), new Int32(0), new Int32(harnessZ)], state: new Int32(stoneState) });
  }

  for (let y = 0; y < sy; y++) {
    for (let z = 0; z < sz; z++) {
      for (let x = 0; x < sx; x++) {
        const i = voxelIndex(x, y, z, ir.size);
        if (ir.presence[i] !== VoxelPresence.BLOCK) continue;
        const st = ir.palette[ir.paletteIndices[i]!]!;
        const pIdx = addPalette(st.blockId, st.properties as Record<string, string>);
        // Strip BE cleanly on allowed empty decorative control blocks so they never execute!
        const rawBe = DECORATIVE_CONTROL_STRIP_BE_IDS.has(st.blockId) ? undefined : beMap.get(`${x},${y},${z}`);
        blocks.push({
          pos: [new Int32(x), new Int32(y + 1), new Int32(z)],
          state: new Int32(pIdx),
          ...(rawBe ? { nbt: rawBe } : {}),
        });
      }
    }
  }

  // Test harness blocks at z = harnessZ
  blocks.push({
    pos: [new Int32(0), new Int32(1), new Int32(harnessZ)],
    state: new Int32(startState),
    nbt: { id: "minecraft:test_block", mode: "start", message: "", powered: new Int8(0) },
  });
  blocks.push({
    pos: [new Int32(cmdX), new Int32(cmdY), new Int32(cmdZ)],
    state: new Int32(cmdState),
    nbt: {
      id: "minecraft:command_block",
      Command: `function renoblock:setup_${testId}`,
      auto: new Int8(0),
      powered: new Int8(0),
      TrackOutput: new Int8(1),
    },
  });
  blocks.push({
    pos: [new Int32(3), new Int32(1), new Int32(harnessZ)],
    state: new Int32(acceptState),
    nbt: { id: "minecraft:test_block", mode: "accept", message: `PASS:${testId}`, powered: new Int8(0) },
  });
  blocks.push({
    pos: [new Int32(1), new Int32(3), new Int32(harnessZ)],
    state: new Int32(failState),
    nbt: { id: "minecraft:test_block", mode: "fail", message: `FAIL:${testId}`, powered: new Int8(0) },
  });

  const rel = (bx: number, by: number, bz: number) => `~${bx - cmdX} ~${by + 1 - cmdY} ~${bz - cmdZ}`;
  const itemBoxOriginRel = `~${-2 - cmdX} ~${-cmdY} ~${-2 - cmdZ}`;
  const entityBoxOriginRel = `~${-1 - cmdX} ~${-cmdY} ~${-1 - cmdZ}`;
  const scoreKey = scoreKeyForTestId(testId);
  const errPlayer = `#e_${scoreKey}`;
  const cntPlayer = `#c_${scoreKey}`;
  const togPlayer = `#t_${scoreKey}`;
  const markerTag = `rb_o_${testId}`;

  const entities: Array<{ blockPos: [Int32, Int32, Int32]; pos: [number, number, number]; nbt: Record<string, unknown> }> = [];
  const entityCountByType = new Map<string, number>();
  const setupLines: string[] = [
    `say [RB-TICK:${testId}:0]`,
    `scoreboard objectives add rb_err dummy`,
    `scoreboard players set ${errPlayer} rb_err 0`,
    `scoreboard players set ${cntPlayer} rb_err 0`,
    `kill @e[type=minecraft:marker,tag=${markerTag}]`,
    `summon minecraft:marker ~ ~ ~ {Tags:["${markerTag}"]}`,
  ];
  for (const ent of ir.sidecar.entities) {
    const id = ent.meta.id;
    const ap = ent.meta.anchor.pos;
    const raw = (ent.rawNbt && typeof ent.rawNbt === "object" ? ent.rawNbt : {}) as Record<string, unknown>;
    if (id === "minecraft:painting") {
      setupLines.push(formatPaintingSummonCommand(raw, rel(Math.trunc(ap.x), Math.trunc(ap.y), Math.trunc(ap.z))));
      entityCountByType.set(id, (entityCountByType.get(id) ?? 0) + 1);
    } else if (id === "minecraft:item_frame" || id === "minecraft:glow_item_frame") {
      setupLines.push(formatItemFrameSummonCommand(id, raw, rel(Math.trunc(ap.x), Math.trunc(ap.y), Math.trunc(ap.z))));
      entityCountByType.set(id, (entityCountByType.get(id) ?? 0) + 1);
    } else {
      const shifted = shiftEntityForStructure(raw, 1, 0, 0);
      if (shifted) {
        entities.push(shifted);
        entityCountByType.set(id, (entityCountByType.get(id) ?? 0) + 1);
      }
    }
  }

  let extraFunctions: Readonly<Record<string, string>> = {};
  let tick200Mcfunction = "";
  let verifyMcfunction = "";
  let totalChecks = 0;
  let requiredMaxTicks = setupTicks + 40;

  if (spec.actionContract) {
    const compiled = compileActionContract({
      testId,
      ir,
      spec,
      contract: spec.actionContract,
      buildMarkerTag: markerTag,
      harnessMarkerTag: markerTag,
      rel,
      itemBoxOriginRel,
      entityBoxOriginRel,
      errPlayer,
      cntPlayer,
      togPlayer,
      entityCountByType,
      acceptTriggerCmd: "setblock ~1 ~ ~ minecraft:redstone_block",
      failTriggerCmd: "setblock ~ ~1 ~ minecraft:redstone_block",
    });
    setupLines.push(`schedule function renoblock:${compiled.entryFunctionName} ${compiled.entryDelayTicks}t append`);
    extraFunctions = compiled.functions;
    tick200Mcfunction = `execute at @e[type=minecraft:marker,tag=${markerTag},limit=1] run function renoblock:${compiled.entryFunctionName}\n`;
    verifyMcfunction = Object.values(compiled.functions).join("\n");
    totalChecks = compiled.totalChecks;
    requiredMaxTicks = compiled.totalPlannedTicks + 60;
  } else {
    setupLines.push(`schedule function renoblock:tick200_${testId} ${setupTicks}t append`);
    tick200Mcfunction = `execute at @e[type=minecraft:marker,tag=${markerTag},limit=1] run function renoblock:verify_${testId}\n`;
    const baseVer = buildBaselineVerificationLines({
      testId,
      ir,
      spec,
      rel,
      itemBoxOriginRel,
      entityBoxOriginRel,
      errPlayer,
      cntPlayer,
      entityCountByType,
    });
    const verifyLines = [
      `say [RB-TICK:${testId}:${setupTicks}]`,
      `scoreboard objectives add rb_err dummy`,
      `scoreboard players set ${errPlayer} rb_err 0`,
      `scoreboard players set ${cntPlayer} rb_err 0`,
      ...baseVer.lines,
      `execute if score ${errPlayer} rb_err matches 0 run say [RB-ASSERT:${testId}:baseline_retention:ok]`,
      `execute unless score ${errPlayer} rb_err matches 0 run say [RB-ASSERT:${testId}:baseline_retention:fail]`,
      `execute if score ${errPlayer} rb_err matches 0 run setblock ~1 ~ ~ minecraft:redstone_block`,
      `execute unless score ${errPlayer} rb_err matches 0 run setblock ~ ~1 ~ minecraft:redstone_block`,
    ];
    verifyMcfunction = verifyLines.join("\n") + "\n";
    totalChecks = baseVer.totalChecks;
  }

  const nbtRoot = {
    DataVersion: new Int32(ir.dataVersion),
    size: [new Int32(outSx), new Int32(outSy), new Int32(outSz)],
    palette,
    blocks,
    entities,
  };
  const rawNbt = await writeNbt(nbtRoot, { endian: "big", compression: null, bedrockLevel: false });
  const structureNbtGzip = gzipSync(rawNbt);

  return {
    testId,
    structureNbtGzip,
    setupMcfunction: setupLines.join("\n") + "\n",
    tick200Mcfunction,
    verifyMcfunction,
    extraFunctions,
    requiredMaxTicks,
    totalChecks,
  };
}

// ============================================================================
// Multi-Tile Disjoint-Arena Exporter (Tiny 5x4x5 Harness + /place template)
// ============================================================================

export interface MultiTileGameTestArtifacts {
  readonly testId: string;
  readonly splitPlan: TileSplitPlan;
  readonly arena: DisjointArenaLayout;
  readonly harnessStructureName: string;
  readonly harnessNbtGzip: Uint8Array;
  readonly tileStructures: ReadonlyArray<{
    readonly structureName: string;
    readonly tile: TileSliceBounds;
    readonly placeOrigin: Vec3;
    readonly nbtGzip: Uint8Array;
  }>;
  readonly functions: Readonly<Record<string, string>>;
  readonly requiredMaxTicks: number;
  readonly totalChecks: number;
}

async function buildTinyHarnessNbt(dataVersion: number, testId: string): Promise<Uint8Array> {
  // 5x4x5 harness with guaranteed air isolation between command_block and accept/fail triggers:
  // - y=0: stone floor (5x5)
  // - (0,1,1)=test_block[start], (1,1,1)=command_block (rb_h_<id> anchor)
  // - (3,1,1)=air (accept trigger: setblock ~2 ~0 ~0), (4,1,1)=test_block[accept]
  // - (1,1,3)=air (fail trigger: setblock ~0 ~0 ~2), (1,1,4)=test_block[fail]
  const palette: Array<{ Name: string; Properties?: Record<string, string> }> = [
    { Name: "minecraft:stone" },
    { Name: "minecraft:air" },
    { Name: "minecraft:test_block", Properties: { mode: "start" } },
    { Name: "minecraft:command_block", Properties: { conditional: "false", facing: "east" } },
    { Name: "minecraft:test_block", Properties: { mode: "accept" } },
    { Name: "minecraft:test_block", Properties: { mode: "fail" } },
  ];
  const blocks: Array<{ pos: [Int32, Int32, Int32]; state: Int32; nbt?: Record<string, unknown> }> = [];
  for (let z = 0; z < 5; z++) {
    for (let x = 0; x < 5; x++) {
      blocks.push({ pos: [new Int32(x), new Int32(0), new Int32(z)], state: new Int32(0) });
    }
  }
  for (let y = 1; y < 4; y++) {
    for (let z = 0; z < 5; z++) {
      for (let x = 0; x < 5; x++) {
        if (x === 0 && y === 1 && z === 1) {
          blocks.push({
            pos: [new Int32(x), new Int32(y), new Int32(z)],
            state: new Int32(2),
            nbt: { id: "minecraft:test_block", mode: "start", message: "", powered: new Int8(0) },
          });
        } else if (x === 1 && y === 1 && z === 1) {
          blocks.push({
            pos: [new Int32(x), new Int32(y), new Int32(z)],
            state: new Int32(3),
            nbt: {
              id: "minecraft:command_block",
              Command: `function renoblock:setup_${testId}`,
              auto: new Int8(0),
              powered: new Int8(0),
              TrackOutput: new Int8(1),
            },
          });
        } else if (x === 4 && y === 1 && z === 1) {
          blocks.push({
            pos: [new Int32(x), new Int32(y), new Int32(z)],
            state: new Int32(4),
            nbt: { id: "minecraft:test_block", mode: "accept", message: `PASS:${testId}`, powered: new Int8(0) },
          });
        } else if (x === 1 && y === 1 && z === 4) {
          blocks.push({
            pos: [new Int32(x), new Int32(y), new Int32(z)],
            state: new Int32(5),
            nbt: { id: "minecraft:test_block", mode: "fail", message: `FAIL:${testId}`, powered: new Int8(0) },
          });
        } else {
          blocks.push({ pos: [new Int32(x), new Int32(y), new Int32(z)], state: new Int32(1) });
        }
      }
    }
  }
  const rawNbt = await writeNbt(
    {
      DataVersion: new Int32(dataVersion),
      size: [new Int32(5), new Int32(4), new Int32(5)],
      palette,
      blocks,
      entities: [],
    },
    { endian: "big", compression: null, bedrockLevel: false },
  );
  return gzipSync(rawNbt);
}

/**
 * Exports any build up to `192³` / `512k` voxels / `16` tiles into a tiny `5x4x5` harness +
 * minimum-coupling StructureTemplate tiles placed in a collision-free absolute world arena
 * via `forceload` + `/place template` in tick 0, with hanging entities summoned AFTER all tiles
 * and optional declarative `RedstoneActionContract` execution!
 */
export async function buildMultiTileGameTestArtifacts(
  spec: GameTestBuildSpec,
  arena: DisjointArenaLayout,
  setupTicks = 200,
): Promise<MultiTileGameTestArtifacts> {
  const testId = sanitizeId(spec.testId);
  const { ir } = spec;
  assertVersionCapability(ir.dataVersion, "liveActionVerify", `gametest(${testId})`);
  assertNoUntrustedControlBlocks(ir, testId);

  const splitPlan = chooseTileSplits(ir, GAMETEST_MAX_SINGLE_TILE);
  const beMap = new Map<string, Record<string, unknown>>();
  for (const be of ir.sidecar.blockEntities) {
    beMap.set(`${be.pos.x},${be.pos.y},${be.pos.z}`, stripRawBeCoords(be.rawNbt as Record<string, unknown>));
  }

  // Assign non-hanging entities to the tile containing their anchor
  const nonHangingByTile = new Map<string, Array<{ blockPos: [Int32, Int32, Int32]; pos: [number, number, number]; nbt: Record<string, unknown> }>>();
  const hangingEntities: Array<{
    readonly id: "minecraft:painting" | "minecraft:item_frame" | "minecraft:glow_item_frame";
    readonly anchor: Vec3;
    readonly raw: Record<string, unknown>;
  }> = [];
  const entityCountByType = new Map<string, number>();

  for (const ent of ir.sidecar.entities) {
    const id = ent.meta.id;
    const ap = ent.meta.anchor.pos;
    const raw = (ent.rawNbt && typeof ent.rawNbt === "object" ? ent.rawNbt : {}) as Record<string, unknown>;
    if (id === "minecraft:painting" || id === "minecraft:item_frame" || id === "minecraft:glow_item_frame") {
      hangingEntities.push({ id, anchor: ap, raw });
      entityCountByType.set(id, (entityCountByType.get(id) ?? 0) + 1);
      continue;
    }
    const cx = clampInt(ap.x, 0, ir.size.x - 1, 0);
    const cy = clampInt(ap.y, 0, ir.size.y - 1, 0);
    const cz = clampInt(ap.z, 0, ir.size.z - 1, 0);
    const ownerTile =
      splitPlan.tiles.find(
        (t) => cx >= t.min.x && cx <= t.max.x && cy >= t.min.y && cy <= t.max.y && cz >= t.min.z && cz <= t.max.z,
      ) ?? splitPlan.tiles[0]!;
    const yOff = (ownerTile.hasFloorPad ? 1 : 0) - ownerTile.min.y;
    const shifted = shiftEntityForStructure(raw, yOff, -ownerTile.min.x, -ownerTile.min.z);
    if (shifted) {
      let arr = nonHangingByTile.get(ownerTile.tileId);
      if (!arr) {
        arr = [];
        nonHangingByTile.set(ownerTile.tileId, arr);
      }
      arr.push(shifted);
      entityCountByType.set(id, (entityCountByType.get(id) ?? 0) + 1);
    }
  }

  // Export every tile bottom-up (iy ascending) with y=0 stone floor built into iy===0 tiles
  const tileStructures: Array<{
    readonly structureName: string;
    readonly tile: TileSliceBounds;
    readonly placeOrigin: Vec3;
    readonly nbtGzip: Uint8Array;
  }> = [];

  for (const tile of splitPlan.tiles) {
    const palette: Array<{ Name: string; Properties?: Record<string, string> }> = [];
    const pMap = new Map<string, number>();
    const addPalette = (name: string, props?: Record<string, string>): number => {
      const sortedKeys = props ? Object.keys(props).sort() : [];
      const key = sortedKeys.length > 0 ? `${name}[${sortedKeys.map((k) => `${k}=${props![k]}`).join(",")}]` : name;
      const existing = pMap.get(key);
      if (existing !== undefined) return existing;
      const idx = palette.length;
      const entry: { Name: string; Properties?: Record<string, string> } = { Name: name };
      if (sortedKeys.length > 0) {
        const cleanProps: Record<string, string> = {};
        for (const k of sortedKeys) cleanProps[k] = String(props![k]);
        entry.Properties = cleanProps;
      }
      palette.push(entry);
      pMap.set(key, idx);
      return idx;
    };

    const blocks: Array<{ pos: [Int32, Int32, Int32]; state: Int32; nbt?: Record<string, unknown> }> = [];
    const yPad = tile.hasFloorPad ? 1 : 0;
    if (tile.hasFloorPad) {
      const stoneState = addPalette("minecraft:stone");
      for (let dz = 0; dz < tile.size.z; dz++) {
        for (let dx = 0; dx < tile.size.x; dx++) {
          blocks.push({ pos: [new Int32(dx), new Int32(0), new Int32(dz)], state: new Int32(stoneState) });
        }
      }
    }

    for (let y = tile.min.y; y <= tile.max.y; y++) {
      const ly = y - tile.min.y + yPad;
      for (let z = tile.min.z; z <= tile.max.z; z++) {
        const lz = z - tile.min.z;
        for (let x = tile.min.x; x <= tile.max.x; x++) {
          const lx = x - tile.min.x;
          const idx = voxelIndex(x, y, z, ir.size);
          if (ir.presence[idx] !== VoxelPresence.BLOCK) continue;
          const st = ir.palette[ir.paletteIndices[idx]!]!;
          const pIdx = addPalette(st.blockId, st.properties as Record<string, string>);
          const rawBe = DECORATIVE_CONTROL_STRIP_BE_IDS.has(st.blockId) ? undefined : beMap.get(`${x},${y},${z}`);
          blocks.push({
            pos: [new Int32(lx), new Int32(ly), new Int32(lz)],
            state: new Int32(pIdx),
            ...(rawBe ? { nbt: rawBe } : {}),
          });
        }
      }
    }

    const nbtRoot = {
      DataVersion: new Int32(ir.dataVersion),
      size: [new Int32(tile.size.x), new Int32(tile.size.y + yPad), new Int32(tile.size.z)],
      palette,
      blocks,
      entities: nonHangingByTile.get(tile.tileId) ?? [],
    };
    const rawNbt = await writeNbt(nbtRoot, { endian: "big", compression: null, bedrockLevel: false });
    const structureName = `${testId}_${tile.tileId}`;
    const placeOrigin: Vec3 = {
      x: arena.arenaOrigin.x + tile.min.x,
      y: arena.arenaOrigin.y + (tile.hasFloorPad ? 0 : tile.min.y + 1),
      z: arena.arenaOrigin.z + tile.min.z,
    };
    tileStructures.push({
      structureName,
      tile,
      placeOrigin,
      nbtGzip: gzipSync(rawNbt),
    });
  }

  const harnessStructureName = `harness_${testId}`;
  const harnessNbtGzip = await buildTinyHarnessNbt(ir.dataVersion, testId);

  const buildMarkerTag = `rb_b_${testId}`;
  const harnessMarkerTag = `rb_h_${testId}`;
  const scoreKey = scoreKeyForTestId(testId);
  const errPlayer = `#e_${scoreKey}`;
  const cntPlayer = `#c_${scoreKey}`;
  const togPlayer = `#t_${scoreKey}`;

  // Relative to rb_b_<testId> at (arenaX, arenaY, arenaZ), build voxel (bx,by,bz) is at (~bx, ~(by+1), ~bz)
  const rel = (bx: number, by: number, bz: number) => `~${bx} ~${by + 1} ~${bz}`;
  const itemBoxOriginRel = `~-2 ~0 ~-2`;
  const entityBoxOriginRel = `~-1 ~0 ~-1`;
  const forceloadAddCmd = `forceload add ${arena.forceloadMin.x} ${arena.forceloadMin.z} ${arena.forceloadMax.x} ${arena.forceloadMax.z}`;
  const forceloadRemoveCmd = `forceload remove ${arena.forceloadMin.x} ${arena.forceloadMin.z} ${arena.forceloadMax.x} ${arena.forceloadMax.z}`;

  const setupLines: string[] = [
    `say [RB-TICK:${testId}:0]`,
    forceloadAddCmd,
    `scoreboard objectives add rb_err dummy`,
    `scoreboard players set ${errPlayer} rb_err 0`,
    `scoreboard players set ${cntPlayer} rb_err 0`,
    `kill @e[type=minecraft:marker,tag=${harnessMarkerTag}]`,
    `summon minecraft:marker ~ ~ ~ {Tags:["${harnessMarkerTag}"]}`,
    `kill @e[type=minecraft:marker,tag=${buildMarkerTag}]`,
    `summon minecraft:marker ${arena.arenaOrigin.x} ${arena.arenaOrigin.y} ${arena.arenaOrigin.z} {Tags:["${buildMarkerTag}"]}`,
  ];

  // 1) Place ALL tiles in the same tick 0 before summoning hanging entities!
  for (const ts of tileStructures) {
    setupLines.push(`place template renoblock:${ts.structureName} ${ts.placeOrigin.x} ${ts.placeOrigin.y} ${ts.placeOrigin.z}`);
  }

  const functions: Record<string, string> = {};

  // 2) Summon hanging entities via rb_b_<id> marker at tick 2 (strictly AFTER all tiles are placed AND after
  //    newly forceloaded arena chunks finish transitioning PersistentEntitySectionManager to ENTITY_TICKING!).
  if (hangingEntities.length > 0) {
    const spawnEntLines: string[] = [
      `execute unless entity @e[type=minecraft:marker,tag=${buildMarkerTag}] run summon minecraft:marker ${arena.arenaOrigin.x} ${arena.arenaOrigin.y} ${arena.arenaOrigin.z} {Tags:["${buildMarkerTag}"]}`,
    ];
    for (const h of hangingEntities) {
      const relCoord = rel(Math.trunc(h.anchor.x), Math.trunc(h.anchor.y), Math.trunc(h.anchor.z));
      const summonCmd =
        h.id === "minecraft:painting"
          ? formatPaintingSummonCommand(h.raw, relCoord)
          : formatItemFrameSummonCommand(h.id, h.raw, relCoord);
      spawnEntLines.push(`execute at @e[type=minecraft:marker,tag=${buildMarkerTag},limit=1] run ${summonCmd}`);
    }
    functions[`spawn_ent_${testId}`] = spawnEntLines.join("\n") + "\n";
    setupLines.push(`schedule function renoblock:spawn_ent_${testId} 2t append`);
  }

  let totalChecks = 0;
  let requiredMaxTicks = setupTicks + 40;

  if (spec.actionContract) {
    const compiled = compileActionContract({
      testId,
      ir,
      spec,
      contract: spec.actionContract,
      buildMarkerTag,
      harnessMarkerTag,
      rel,
      itemBoxOriginRel,
      entityBoxOriginRel,
      errPlayer,
      cntPlayer,
      togPlayer,
      entityCountByType,
      acceptTriggerCmd: "setblock ~2 ~0 ~0 minecraft:redstone_block",
      failTriggerCmd: "setblock ~0 ~0 ~2 minecraft:redstone_block",
      cleanupBeforeFinishCmd: forceloadRemoveCmd,
      minSettleTicks: hangingEntities.length > 0 ? 4 : 1,
    });
    setupLines.push(`schedule function renoblock:${compiled.entryFunctionName} ${compiled.entryDelayTicks}t append`);
    Object.assign(functions, compiled.functions);
    totalChecks = compiled.totalChecks;
    requiredMaxTicks = compiled.totalPlannedTicks + 60;
  } else {
    const tickDelay = hangingEntities.length > 0 ? Math.max(4, setupTicks) : setupTicks;
    setupLines.push(`schedule function renoblock:tick200_${testId} ${tickDelay}t append`);
    const baseVer = buildBaselineVerificationLines({
      testId,
      ir,
      spec,
      rel,
      itemBoxOriginRel,
      entityBoxOriginRel,
      errPlayer,
      cntPlayer,
      entityCountByType,
    });
    totalChecks = baseVer.totalChecks;
    functions[`verify_${testId}`] = [
      `scoreboard objectives add rb_err dummy`,
      `scoreboard players set ${errPlayer} rb_err 0`,
      `scoreboard players set ${cntPlayer} rb_err 0`,
      ...baseVer.lines,
      `execute if score ${errPlayer} rb_err matches 0 run say [RB-ASSERT:${testId}:baseline_retention:ok]`,
      `execute unless score ${errPlayer} rb_err matches 0 run say [RB-ASSERT:${testId}:baseline_retention:fail]`,
    ].join("\n") + "\n";
    functions[`tick200_${testId}`] = [
      `say [RB-TICK:${testId}:${tickDelay}]`,
      `execute unless entity @e[type=minecraft:marker,tag=${buildMarkerTag}] run say [RB-ASSERT:${testId}:build_marker_present:fail]`,
      `execute unless entity @e[type=minecraft:marker,tag=${buildMarkerTag}] run say [RB-FAIL:${testId}] missing_build_marker`,
      `execute unless entity @e[type=minecraft:marker,tag=${buildMarkerTag}] run scoreboard players add ${errPlayer} rb_err 1`,
      `execute at @e[type=minecraft:marker,tag=${buildMarkerTag},limit=1] run function renoblock:verify_${testId}`,
      forceloadRemoveCmd,
      `execute if score ${errPlayer} rb_err matches 0 at @e[type=minecraft:marker,tag=${harnessMarkerTag},limit=1] run setblock ~2 ~0 ~0 minecraft:redstone_block`,
      `execute unless score ${errPlayer} rb_err matches 0 at @e[type=minecraft:marker,tag=${harnessMarkerTag},limit=1] run setblock ~0 ~0 ~2 minecraft:redstone_block`,
    ].join("\n") + "\n";
  }

  functions[`setup_${testId}`] = setupLines.join("\n") + "\n";

  return {
    testId,
    splitPlan,
    arena,
    harnessStructureName,
    harnessNbtGzip,
    tileStructures,
    functions,
    requiredMaxTicks,
    totalChecks,
  };
}

// ============================================================================
// JUnit XML Parser & Evaluator
// ============================================================================

const TIMEOUT_FAILURE_RE = /didn't succeed or fail within\s+(\d+)\s+ticks|timed out/i;

export function parseJunitXml(
  xmlText: string,
): Array<{ name: string; status: "passed" | "failed" | "timeout" | "error" | "skipped"; passed: boolean; durationSec: number; failureMessage?: string }> {
  const results: Array<{
    name: string;
    status: "passed" | "failed" | "timeout" | "error" | "skipped";
    passed: boolean;
    durationSec: number;
    failureMessage?: string;
  }> = [];
  const re = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xmlText)) !== null) {
    const attrs = m[1] ?? "";
    const body = m[2] ?? "";
    const nameM = /(?:^|\s)name="([^"]+)"/.exec(attrs);
    const timeM = /(?:^|\s)time="([^"]+)"/.exec(attrs);
    const failM = /<failure\b([^>]*?)(?:\/>|>([\s\S]*?)<\/failure>)/.exec(body);
    const errM = /<error\b([^>]*?)(?:\/>|>([\s\S]*?)<\/error>)/.exec(body);
    const skipM = /<skipped\b([^>]*?)(?:\/>|>([\s\S]*?)<\/skipped>)/.exec(body);
    const name = nameM ? nameM[1]! : "unknown";
    const durationSec = timeM ? Number(timeM[1]) || 0 : 0;

    let status: "passed" | "failed" | "timeout" | "error" | "skipped" = "passed";
    let failureMessage: string | undefined;
    if (errM) {
      status = "error";
      const attrMsg = /(?:^|\s)message="([^"]*)"/.exec(errM[1] ?? "")?.[1];
      failureMessage = (attrMsg ?? errM[2] ?? "").trim() || "GameTest error";
    } else if (failM) {
      const attrMsg = /(?:^|\s)message="([^"]*)"/.exec(failM[1] ?? "")?.[1];
      const rawMsg = (attrMsg ?? failM[2] ?? "").trim();
      status = TIMEOUT_FAILURE_RE.test(rawMsg) ? "timeout" : "failed";
      failureMessage = rawMsg;
    } else if (skipM) {
      status = "skipped";
      const attrMsg = /(?:^|\s)message="([^"]*)"/.exec(skipM[1] ?? "")?.[1];
      failureMessage = (attrMsg ?? skipM[2] ?? "").trim() || "GameTest skipped";
    }

    results.push({
      name,
      status,
      passed: status === "passed",
      durationSec,
      ...(failureMessage !== undefined ? { failureMessage } : {}),
    });
  }

  const totalOpeningTags = (xmlText.match(/<testcase\b/g) ?? []).length;
  if (totalOpeningTags !== results.length) {
    results.push({
      name: "__malformed_junit_xml__",
      status: "error",
      passed: false,
      durationSec: 0,
      failureMessage: `Malformed or truncated junit.xml: found ${totalOpeningTags} <testcase> openers but only ${results.length} complete elements`,
    });
  }

  return results;
}

export function extractGameTestTelemetryFromStdout(stdout: string): Map<string, GameTestStdoutTelemetry> {
  interface MutableTelemetry {
    actualFinalTick: number | null;
    observedTicks: number[];
    executedAssertionNames: string[];
    passedAssertionNames: string[];
    failedAssertionNames: string[];
    failReasons: string[];
  }
  const map = new Map<string, MutableTelemetry>();
  const ensure = (testId: string): MutableTelemetry => {
    let entry = map.get(testId);
    if (!entry) {
      entry = {
        actualFinalTick: null,
        observedTicks: [],
        executedAssertionNames: [],
        passedAssertionNames: [],
        failedAssertionNames: [],
        failReasons: [],
      };
      map.set(testId, entry);
    }
    return entry;
  };

  const tickRe = /\[RB-TICK:([a-z0-9_]+):(\d+)\]/g;
  let tm: RegExpExecArray | null;
  while ((tm = tickRe.exec(stdout)) !== null) {
    const testId = tm[1]!;
    const tick = Number(tm[2]);
    if (!Number.isSafeInteger(tick)) continue;
    const entry = ensure(testId);
    if (!entry.observedTicks.includes(tick)) entry.observedTicks.push(tick);
    entry.actualFinalTick = entry.actualFinalTick === null ? tick : Math.max(entry.actualFinalTick, tick);
  }

  const assertRe = /\[RB-ASSERT:([a-z0-9_]+):([a-z0-9_.-]+):(ok|fail)\]/g;
  let am: RegExpExecArray | null;
  while ((am = assertRe.exec(stdout)) !== null) {
    const testId = am[1]!;
    const stepName = am[2]!;
    const outcome = am[3]!;
    const entry = ensure(testId);
    if (!entry.executedAssertionNames.includes(stepName)) entry.executedAssertionNames.push(stepName);
    if (outcome === "ok") {
      if (!entry.passedAssertionNames.includes(stepName)) entry.passedAssertionNames.push(stepName);
    } else {
      if (!entry.failedAssertionNames.includes(stepName)) entry.failedAssertionNames.push(stepName);
    }
  }

  const failRe = /\[RB-FAIL:([a-z0-9_]+)\]\s+([^\r\n]+)/g;
  let fm: RegExpExecArray | null;
  while ((fm = failRe.exec(stdout)) !== null) {
    const testId = fm[1]!;
    const reason = fm[2]!.trim();
    if (!reason) continue;
    const entry = ensure(testId);
    if (!entry.failReasons.includes(reason)) entry.failReasons.push(reason);
  }

  return map;
}

export function extractRbFailReasonsFromStdout(stdout: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [testId, tel] of extractGameTestTelemetryFromStdout(stdout).entries()) {
    if (tel.failReasons.length > 0) {
      out.set(testId, [...tel.failReasons]);
    }
  }
  return out;
}

export function evaluateJunitCasesAgainstPlan(
  parsedCases: readonly ReturnType<typeof parseJunitXml>[number][],
  plannedSpecs: ReadonlyArray<{ readonly testId: string; readonly expectPass: boolean; readonly expectedFailureMatch?: string }>,
  logFailReasonsByTestId?: ReadonlyMap<string, readonly string[]>,
  telemetryByTestId?: ReadonlyMap<string, GameTestStdoutTelemetry>,
): { readonly passed: boolean; readonly cases: readonly GameTestCaseResult[] } {
  const planById = new Map(plannedSpecs.map((p) => [p.testId, p]));
  const seenIds = new Set<string>();
  const cases: GameTestCaseResult[] = [];
  let hasIntegrityIssue = false;

  for (const c of parsedCases) {
    const cleanId = c.name.replace(/^renoblock:/, "").split("/")[0]!;
    const tel = telemetryByTestId?.get(cleanId);
    const actualFinalTick = tel?.actualFinalTick ?? null;
    const executedAssertionNames = tel?.executedAssertionNames ?? [];
    const passedAssertionNames = tel?.passedAssertionNames ?? [];
    const failedAssertionNames = tel?.failedAssertionNames ?? [];
    const plan = planById.get(cleanId);
    if (!plan) {
      hasIntegrityIssue = true;
      const msg = c.failureMessage || `Unexpected testcase "${cleanId}" not in planned suite`;
      cases.push({
        testId: cleanId,
        status: c.status === "error" ? "error" : "unexpected",
        passed: false,
        expectedPass: false,
        matchesExpectation: false,
        durationSec: c.durationSec,
        failureMessage: msg,
        actualFinalTick,
        executedAssertionNames,
        failedAssertionNames,
        observedReason: `${c.status === "error" ? "error" : "unexpected"}: ${msg}`,
      });
      continue;
    }
    if (seenIds.has(cleanId)) {
      hasIntegrityIssue = true;
      const msg = `Duplicate testcase "${cleanId}" in junit.xml`;
      cases.push({
        testId: cleanId,
        status: "duplicate",
        passed: false,
        expectedPass: plan.expectPass,
        matchesExpectation: false,
        durationSec: c.durationSec,
        failureMessage: msg,
        actualFinalTick,
        executedAssertionNames,
        failedAssertionNames,
        observedReason: `duplicate: ${msg}`,
      });
      continue;
    }
    seenIds.add(cleanId);

    // Enrich failure message ONLY when JUnit confirms our own fail block triggered (`FAIL:${cleanId}`),
    // so timeouts/crashes/empty `<failure/>` can NEVER masquerade as expected negative failures!
    const rawMsg = (c.failureMessage ?? "").trim();
    const isGenuineHarnessFailTrigger =
      c.status === "failed" && rawMsg.length > 0 && !TIMEOUT_FAILURE_RE.test(rawMsg) && rawMsg.includes(`FAIL:${cleanId}`);
    const rawLogReasons = logFailReasonsByTestId?.get(cleanId) ?? tel?.failReasons ?? [];
    const logReasons = isGenuineHarnessFailTrigger ? rawLogReasons : [];
    const effectiveFailureMessage =
      logReasons.length > 0 ? `${rawMsg} | ${logReasons.join("; ")}` : c.failureMessage;

    let matchesExpectation = false;
    if (c.status === "passed") {
      matchesExpectation = plan.expectPass === true;
    } else if (c.status === "failed") {
      if (plan.expectPass === false) {
        if (rawMsg.length > 0 && !TIMEOUT_FAILURE_RE.test(rawMsg)) {
          if (plan.expectedFailureMatch) {
            matchesExpectation =
              rawMsg.includes(plan.expectedFailureMatch) ||
              (isGenuineHarnessFailTrigger && logReasons.some((r) => r.includes(plan.expectedFailureMatch!)));
          } else {
            matchesExpectation = rawMsg.includes(`FAIL:${cleanId}`);
          }
        }
      }
    }

    let observedReason: string;
    if (c.status === "passed") {
      observedReason =
        actualFinalTick !== null
          ? `passed_at_tick_${actualFinalTick} (${passedAssertionNames.length}/${executedAssertionNames.length} assertions ok)`
          : "passed_without_stdout_telemetry";
    } else if (c.status === "failed") {
      const tickLabel = actualFinalTick !== null ? String(actualFinalTick) : "unknown";
      if (logReasons.length > 0) {
        observedReason = `failed_at_tick_${tickLabel}: ${logReasons.join("; ")}`;
      } else if (failedAssertionNames.length > 0) {
        observedReason = `failed_at_tick_${tickLabel}: ${failedAssertionNames.join(", ")}`;
      } else {
        observedReason = `failed_at_tick_${tickLabel}: ${rawMsg || "unknown_failure"}`;
      }
    } else if (c.status === "timeout") {
      const tickLabel = actualFinalTick !== null ? String(actualFinalTick) : "none";
      observedReason = `timeout_after_observed_tick_${tickLabel}: ${rawMsg || "timed_out"}`;
    } else {
      observedReason = `${c.status}: ${rawMsg || c.status}`;
    }

    cases.push({
      testId: cleanId,
      status: c.status,
      passed: c.passed,
      expectedPass: plan.expectPass,
      matchesExpectation,
      durationSec: c.durationSec,
      ...(effectiveFailureMessage ? { failureMessage: effectiveFailureMessage } : {}),
      actualFinalTick,
      executedAssertionNames,
      failedAssertionNames,
      observedReason,
    });
  }

  for (const plan of plannedSpecs) {
    if (!seenIds.has(plan.testId)) {
      hasIntegrityIssue = true;
      const tel = telemetryByTestId?.get(plan.testId);
      const msg = `Planned testcase "${plan.testId}" missing from junit.xml`;
      cases.push({
        testId: plan.testId,
        status: "missing",
        passed: false,
        expectedPass: plan.expectPass,
        matchesExpectation: false,
        durationSec: 0,
        failureMessage: msg,
        actualFinalTick: tel?.actualFinalTick ?? null,
        executedAssertionNames: tel?.executedAssertionNames ?? [],
        failedAssertionNames: tel?.failedAssertionNames ?? [],
        observedReason: `missing: ${msg}`,
      });
    }
  }

  const allMatched = !hasIntegrityIssue && cases.length === plannedSpecs.length && cases.every((c) => c.matchesExpectation);
  return { passed: allMatched, cases };
}

// ============================================================================
// Headless MC 1.21.11 GameTest Batch Runner
// ============================================================================

/**
 * Runs Java 21 + Minecraft 1.21.11 official headless GameTest (`net.minecraft.gametest.Main`)
 * on 1 or more builds in a single fast JVM boot, using:
 * - Isolated per-batch temp directory (`rb_gt_batch_*` + `.renoblock_gametest_batch` marker)
 * - Active untrusted control-block gate
 * - Automatic minimum-coupling multi-tile splitting + collision-free disjoint world arenas for >48x46x45 builds
 * - Declarative `RedstoneActionContract` execution + strict JUnit & `[RB-FAIL]` negative-control judging.
 */
export async function runHeadlessGameTests(opts: {
  readonly builds: readonly GameTestBuildSpec[];
  readonly workDir: string;
  readonly setupTicks?: number;
  readonly maxTicks?: number;
  readonly acceptMojangEula?: boolean;
  readonly mirror?: "auto" | "mojang" | "bmclapi";
  readonly javaBin?: string;
  readonly timeoutMs?: number;
  /** When true, removes ONLY the isolated per-batch dir after reading results (after verifying ownership marker). Default: false. */
  readonly cleanupBatchDir?: boolean;
  readonly log?: (msg: string) => void;
}): Promise<HeadlessGameTestSummary> {
  const log = opts.log ?? (() => {});
  if (opts.builds.length === 0) {
    throw new Error("runHeadlessGameTests requires at least 1 build spec");
  }

  // Static validation BEFORE creating any temp dir or downloading server.jar
  const seenIds = new Set<string>();
  for (const b of opts.builds) {
    const tid = sanitizeId(b.testId);
    if (seenIds.has(tid)) {
      throw new Error(`Duplicate sanitized GameTest ID "${tid}" in suite`);
    }
    seenIds.add(tid);
    assertVersionCapability(b.ir.dataVersion, "liveActionVerify", `gametest(${tid})`);
    assertNoUntrustedControlBlocks(b.ir, tid);
  }

  const setupTicks = opts.setupTicks ?? 200;
  const { batchDir } = createIsolatedGameTestBatchDir(opts.workDir);
  const packsRoot = path.join(batchDir, "packs");
  const packDir = path.join(packsRoot, "renoblock_gametest");
  const universeDir = path.join(batchDir, "universe");
  const junitXmlPath = path.join(batchDir, "junit.xml");
  const runLogPath = path.join(batchDir, "gametest_stdout.log");

  const structDir = path.join(packDir, "data", "renoblock", "structure");
  const funcDir = path.join(packDir, "data", "renoblock", "function");
  const envDir = path.join(packDir, "data", "renoblock", "test_environment");
  const instDir = path.join(packDir, "data", "renoblock", "test_instance");
  fs.mkdirSync(structDir, { recursive: true });
  fs.mkdirSync(funcDir, { recursive: true });
  fs.mkdirSync(envDir, { recursive: true });
  fs.mkdirSync(instDir, { recursive: true });

  try {
    // Minecraft 1.21.11 data pack format (pack_format 94 / min_format 88..max_format 99)
    fs.writeFileSync(
      path.join(packDir, "pack.mcmeta"),
      JSON.stringify(
        {
          pack: {
            description: "Renoblock Headless GameTest Suite",
            pack_format: 94,
            min_format: 88,
            max_format: 99,
          },
        },
        null,
        2,
      ),
    );

    // Deterministic GameTest environment (daytime clear weather, compatible across 1.21.5-1.21.11!)
    fs.writeFileSync(
      path.join(envDir, "renoblock_env.json"),
      JSON.stringify(
        {
          type: "minecraft:all_of",
          definitions: [
            { type: "minecraft:weather", weather: "clear" },
            { type: "minecraft:time_of_day", time: 6000 },
          ],
        },
        null,
        2,
      ),
    );

    const arenaLayouts = computeDisjointArenaLayouts(opts.builds);
    const plannedSpecs: Array<{ testId: string; expectPass: boolean; expectedFailureMatch?: string }> = [];
    const metaByTestId = new Map<
      string,
      { readonly tileCount: number; readonly arenaOrigin?: Vec3; readonly seamCrossings: readonly TileSeamCrossing[] }
    >();
    const seamCrossingsByTestId: Record<string, readonly TileSeamCrossing[]> = {};
    let maxPlannedTicks = 0;

    for (let i = 0; i < opts.builds.length; i++) {
      const b = opts.builds[i]!;
      const arena = arenaLayouts[i]!;
      const { x: sx, y: sy, z: sz } = b.ir.size;
      const useMultiTile = b.useMultiTileArena === true || sx > 48 || sy + 2 > 48 || sz + 3 > 48;

      if (useMultiTile) {
        const built = await buildMultiTileGameTestArtifacts(b, arena, setupTicks);
        plannedSpecs.push({
          testId: built.testId,
          expectPass: b.expectPass ?? true,
          ...(b.expectedFailureMatch ? { expectedFailureMatch: b.expectedFailureMatch } : {}),
        });
        metaByTestId.set(built.testId, {
          tileCount: built.tileStructures.length,
          arenaOrigin: built.arena.arenaOrigin,
          seamCrossings: built.splitPlan.seamCrossings,
        });
        seamCrossingsByTestId[built.testId] = built.splitPlan.seamCrossings;

        fs.writeFileSync(path.join(structDir, `${built.harnessStructureName}.nbt`), built.harnessNbtGzip);
        for (const ts of built.tileStructures) {
          fs.writeFileSync(path.join(structDir, `${ts.structureName}.nbt`), ts.nbtGzip);
        }
        for (const [fnName, fnBody] of Object.entries(built.functions)) {
          fs.writeFileSync(path.join(funcDir, `${fnName}.mcfunction`), fnBody);
        }
        const effectiveMaxTicks = Math.max(opts.maxTicks ?? setupTicks + 40, built.requiredMaxTicks);
        const casePlannedTicks = b.actionContract ? built.requiredMaxTicks - 60 : built.requiredMaxTicks - 40;
        maxPlannedTicks = Math.max(maxPlannedTicks, casePlannedTicks);
        fs.writeFileSync(
          path.join(instDir, `${built.testId}.json`),
          JSON.stringify(
            {
              type: "minecraft:block_based",
              environment: "renoblock:renoblock_env",
              structure: `renoblock:${built.harnessStructureName}`,
              max_ticks: effectiveMaxTicks,
              setup_ticks: 2,
              required: true,
              sky_access: true,
            },
            null,
            2,
          ),
        );
        log(
          `[gametest] Packaged multi-tile test "renoblock:${built.testId}" (${built.tileStructures.length} tiles @ arena (${arena.arenaOrigin.x},${arena.arenaOrigin.y},${arena.arenaOrigin.z}), ${built.splitPlan.seamCrossings.length} seam crossings, ${built.totalChecks} checks)`,
        );
      } else {
        const built = await buildGameTestStructureAndFunction(b, setupTicks);
        plannedSpecs.push({
          testId: built.testId,
          expectPass: b.expectPass ?? true,
          ...(b.expectedFailureMatch ? { expectedFailureMatch: b.expectedFailureMatch } : {}),
        });
        metaByTestId.set(built.testId, {
          tileCount: 1,
          seamCrossings: [],
        });
        seamCrossingsByTestId[built.testId] = [];

        fs.writeFileSync(path.join(structDir, `${built.testId}.nbt`), built.structureNbtGzip);
        fs.writeFileSync(path.join(funcDir, `setup_${built.testId}.mcfunction`), built.setupMcfunction);
        if (!b.actionContract) {
          fs.writeFileSync(path.join(funcDir, `tick200_${built.testId}.mcfunction`), built.tick200Mcfunction);
          fs.writeFileSync(path.join(funcDir, `verify_${built.testId}.mcfunction`), built.verifyMcfunction);
        }
        for (const [fnName, fnBody] of Object.entries(built.extraFunctions)) {
          fs.writeFileSync(path.join(funcDir, `${fnName}.mcfunction`), fnBody);
        }
        const effectiveMaxTicks = Math.max(opts.maxTicks ?? setupTicks + 40, built.requiredMaxTicks);
        const casePlannedTicks = b.actionContract ? built.requiredMaxTicks - 60 : built.requiredMaxTicks - 40;
        maxPlannedTicks = Math.max(maxPlannedTicks, casePlannedTicks);
        fs.writeFileSync(
          path.join(instDir, `${built.testId}.json`),
          JSON.stringify(
            {
              type: "minecraft:block_based",
              environment: "renoblock:renoblock_env",
              structure: `renoblock:${built.testId}`,
              max_ticks: effectiveMaxTicks,
              setup_ticks: 2,
              required: true,
            },
            null,
            2,
          ),
        );
        log(`[gametest] Packaged test "renoblock:${built.testId}" (${built.totalChecks} live assertions @ ${setupTicks} ticks)`);
      }
    }

    const srv = await ensureVanillaServerJar({
      versionId: "1.21.11",
      acceptMojangEula: opts.acceptMojangEula === true,
      mirror: opts.mirror ?? "auto",
      log,
    });

    const javaBin = opts.javaBin ?? "java";
    const args = [
      "-Xmx2G",
      `-DbundlerMainClass=net.minecraft.gametest.Main`,
      "-jar",
      srv.jarPath,
      "--packs",
      packsRoot,
      "--tests",
      "renoblock:*",
      "--universe",
      universeDir,
      "--report",
      junitXmlPath,
    ];
    log(`[gametest] Launching headless MC 1.21.11 GameTest JVM in isolated batch ${path.basename(batchDir)}...`);

    const timeoutMs = opts.timeoutMs ?? 240_000;
    const { stdout, stderr, exitCode } = await new Promise<{ stdout: string; stderr: string; exitCode: number | null }>(
      (resolve, reject) => {
        const child = spawn(javaBin, args, { cwd: batchDir, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => {
          out += String(d);
        });
        child.stderr.on("data", (d) => {
          err += String(d);
        });
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error(`Headless GameTest timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        child.on("error", (e) => {
          clearTimeout(timer);
          reject(e);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ stdout: out, stderr: err, exitCode: code });
        });
      },
    );
    fs.writeFileSync(runLogPath, stdout + "\n--- STDERR ---\n" + stderr);

    if (!fs.existsSync(junitXmlPath)) {
      throw new Error(
        `GameTest exited (code=${exitCode}) without writing junit.xml. Tail log:\n${(stdout + "\n" + stderr).slice(-1600)}`,
      );
    }

    const parsedCases = parseJunitXml(fs.readFileSync(junitXmlPath, "utf8"));
    const telemetryByTestId = extractGameTestTelemetryFromStdout(stdout);
    const logFailReasons = extractRbFailReasonsFromStdout(stdout);
    const evaluated = evaluateJunitCasesAgainstPlan(parsedCases, plannedSpecs, logFailReasons, telemetryByTestId);
    const expectedFailuresCount = plannedSpecs.filter((p) => !p.expectPass).length;
    // MC 1.21.11 GameTest exits with code 0 when all tests pass, or the failed-test count (1..N) when negative controls fail.
    const exitCodeOk =
      expectedFailuresCount === 0
        ? exitCode === 0
        : exitCode !== null && exitCode >= 0 && exitCode <= plannedSpecs.length;

    let actualFinalTick: number | null = null;
    const executedAssertionNames: string[] = [];
    for (const c of evaluated.cases) {
      if (c.actualFinalTick !== null) {
        actualFinalTick = actualFinalTick === null ? c.actualFinalTick : Math.max(actualFinalTick, c.actualFinalTick);
      }
      for (const name of c.executedAssertionNames) {
        if (!executedAssertionNames.includes(name)) executedAssertionNames.push(name);
      }
    }

    let ticksRun = actualFinalTick ?? 0;
    if (actualFinalTick === null) {
      let minTimeoutTick: number | null = null;
      for (const c of evaluated.cases) {
        if (c.status === "timeout" && c.failureMessage) {
          const tm = TIMEOUT_FAILURE_RE.exec(c.failureMessage);
          if (tm && tm[1]) {
            const parsedTick = Number(tm[1]);
            minTimeoutTick = minTimeoutTick === null ? parsedTick : Math.min(minTimeoutTick, parsedTick);
          }
        }
      }
      if (minTimeoutTick !== null) ticksRun = minTimeoutTick;
    }

    const enrichedCases: GameTestCaseResult[] = evaluated.cases.map((c) => {
      const meta = metaByTestId.get(c.testId);
      if (!meta) return c;
      return {
        ...c,
        tileCount: meta.tileCount,
        ...(meta.arenaOrigin ? { arenaOrigin: meta.arenaOrigin } : {}),
        seamCrossings: meta.seamCrossings,
      };
    });

    const observedReason = enrichedCases.map((c) => `${c.testId}: ${c.observedReason}`).join("; ");
    const passed = evaluated.passed && exitCodeOk;
    return {
      passed,
      engine: "gametest",
      ticksRun,
      plannedTicks: maxPlannedTicks,
      actualFinalTick,
      executedAssertionNames,
      observedReason,
      cases: enrichedCases,
      junitXmlPath,
      batchDir,
      seamCrossings: seamCrossingsByTestId,
      notes: `MC 1.21.11 official headless GameTest (planned=${maxPlannedTicks}t, observed=${actualFinalTick !== null ? `${actualFinalTick}t` : "unobserved"}): ${enrichedCases.filter((c) => c.matchesExpectation).length}/${plannedSpecs.length} cases matched expectations (exitCode=${exitCode}).`,
    };
  } finally {
    if (opts.cleanupBatchDir) {
      cleanupIsolatedGameTestBatchDir(batchDir);
    }
  }
}
