import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "fflate";
import { Int8, Int32, write as writeNbt } from "nbtify";
import { voxelIndex, VoxelPresence, type CanonicalVoxelIR } from "@renoblock/contracts";
import { assertSupportedRenovationVersion } from "@renoblock/io";
import { isRedstoneComponent } from "@renoblock/core";

const MOJANG_MANIFEST_URL = "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";
const BMCLAPI_MANIFEST_URL = "https://bmclapi2.bangbang93.com/mc/game/version_manifest_v2.json";
const USER_AGENT = "Renoblock/0.0.1 (+https://github.com/yyty947/Renoblock)";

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
 * (outside the git workspace!) for headless `net.minecraft.gametest.Main` 200-tick verification.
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

export interface GameTestBuildSpec {
  readonly testId: string; // lowercase [a-z0-9_]
  readonly ir: CanonicalVoxelIR;
  /** Optional explicit expectation: true = expect PASS (healthy build), false = expect FAIL (deliberate broken bad-case!). */
  readonly expectPass?: boolean;
  /** Optional regex/substring expected in failureMessage when expectPass is false (prevents harness errors from matching!). */
  readonly expectedFailureMatch?: string;
  /** Optional extra coords of reskinned walls to assert exact blockId intact after 200 ticks. */
  readonly assertBlocks?: readonly { readonly x: number; readonly y: number; readonly z: number; readonly blockId: string }[];
}

export type JunitCaseStatus = "passed" | "failed" | "timeout" | "error" | "skipped" | "missing" | "unexpected" | "duplicate";

export interface GameTestCaseResult {
  readonly testId: string;
  readonly status: JunitCaseStatus;
  readonly passed: boolean;
  readonly expectedPass: boolean;
  readonly matchesExpectation: boolean;
  readonly durationSec: number;
  readonly failureMessage?: string;
}

export interface HeadlessGameTestSummary {
  readonly passed: boolean;
  readonly engine: "gametest";
  readonly ticksRun: number;
  readonly plannedTicks: number;
  readonly cases: readonly GameTestCaseResult[];
  readonly junitXmlPath: string;
  readonly notes: string;
}

function sanitizeId(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "") || "build_test";
}

function stripRawBeCoords(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === "x" || k === "y" || k === "z") continue;
    out[k] = v;
  }
  return out;
}

function shiftEntityForStructure(raw: Record<string, unknown>, yOffset: number): {
  blockPos: [Int32, Int32, Int32];
  pos: [number, number, number];
  nbt: Record<string, unknown>;
} | null {
  const copy: Record<string, unknown> = {};
  // Strip world-anchored coordinates (Pos / block_pos / TileX/Y/Z / UUID) so MC 1.21.11 StructureTemplate
  // binds spawned entities cleanly to (structureOrigin + entity.pos / entity.blockPos) instead of rejecting local coords!
  for (const [k, v] of Object.entries(raw)) {
    if (k === "UUID" || k === "UUIDMost" || k === "UUIDLeast" || k === "Pos" || k === "block_pos" || k === "TileX" || k === "TileY" || k === "TileZ") {
      continue;
    }
    copy[k] = v;
  }
  const posArr = Array.isArray(raw.Pos) ? (raw.Pos as unknown[]).map(Number) : null;
  if (!posArr || posArr.length < 3) return null;
  const px = posArr[0]!;
  const py = posArr[1]! + yOffset;
  const pz = posArr[2]!;

  let bx = Math.floor(px), by = Math.floor(py), bz = Math.floor(pz);
  if (Array.isArray(raw.block_pos) && raw.block_pos.length >= 3) {
    bx = Math.round(Number(raw.block_pos[0]));
    by = Math.round(Number(raw.block_pos[1])) + yOffset;
    bz = Math.round(Number(raw.block_pos[2]));
  } else if (raw.block_pos instanceof Int32Array && raw.block_pos.length >= 3) {
    bx = raw.block_pos[0]!;
    by = raw.block_pos[1]! + yOffset;
    bz = raw.block_pos[2]!;
  } else if (typeof raw.TileX === "number" && typeof raw.TileY === "number" && typeof raw.TileZ === "number") {
    bx = Math.round(raw.TileX);
    by = Math.round(raw.TileY) + yOffset;
    bz = Math.round(raw.TileZ);
  }

  return {
    blockPos: [new Int32(bx), new Int32(by), new Int32(bz)],
    pos: [px, py, pz],
    nbt: copy,
  };
}

/**
 * Exports a `CanonicalVoxelIR` into a vanilla MC 1.21.11 Structure Template `.nbt` (gzipped)
 * plus a companion `.mcfunction` asserting zero popped items, 100% container & item retention,
 * 100% entity retention, and 100% redstone/asserted-block retention after `setupTicks` real ticks!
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
  readonly totalChecks: number;
}> {
  const testId = sanitizeId(spec.testId);
  const { ir } = spec;
  assertSupportedRenovationVersion(ir.dataVersion, `gametest(${testId})`);
  const { x: sx, y: sy, z: sz } = ir.size;
  if (sx > 48 || sy + 2 > 48 || sz + 3 > 48) {
    throw new Error(`Structure ${testId} (${sx}x${sy}x${sz}) exceeds MC 48x48x48 structure template limit`);
  }

  // Layout inside structure:
  // - y=0: solid stone test pad underneath (0..sx-1, 0, 0..sz-1) + harness pad (0..3, 0, sz+1)
  // - y=1..sy: exact renovated build at (0..sx-1, 1..sy, 0..sz-1)
  // - (0,1,sz+1)=test_block[start], (1,1,sz+1)=command_block, (2,1,sz+1)=air, (3,1,sz+1)=test_block[accept],
  //   (1,2,sz+1)=air, (1,3,sz+1)=test_block[fail] (isolated >=2 blocks from start block!)
  const outSx = Math.max(sx, 4);
  const outSy = Math.max(sy + 1, 4);
  const outSz = sz + 2;
  const harnessZ = sz + 1;
  const cmdX = 1, cmdY = 1, cmdZ = harnessZ;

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
  // Floor pad at y=0
  for (let z = 0; z < sz; z++) {
    for (let x = 0; x < sx; x++) {
      blocks.push({ pos: [new Int32(x), new Int32(0), new Int32(z)], state: new Int32(stoneState) });
    }
  }
  for (let x = 0; x < 4; x++) {
    blocks.push({ pos: [new Int32(x), new Int32(0), new Int32(harnessZ)], state: new Int32(stoneState) });
  }

  // Build voxels at y + 1 (assert ALL redstone components without silent 180 truncation!)
  const redstoneSample: Array<{ x: number; y: number; z: number; blockId: string; stateSelector: string }> = [];
  const criticalStatePropKeys = new Set(["facing", "delay", "mode", "type", "axis"]);
  for (let y = 0; y < sy; y++) {
    for (let z = 0; z < sz; z++) {
      for (let x = 0; x < sx; x++) {
        const i = voxelIndex(x, y, z, ir.size);
        if (ir.presence[i] !== VoxelPresence.BLOCK) continue;
        const st = ir.palette[ir.paletteIndices[i]!]!;
        const pIdx = addPalette(st.blockId, st.properties as Record<string, string>);
        const rawBe = beMap.get(`${x},${y},${z}`);
        blocks.push({
          pos: [new Int32(x), new Int32(y + 1), new Int32(z)],
          state: new Int32(pIdx),
          ...(rawBe ? { nbt: rawBe } : {}),
        });
        if (isRedstoneComponent(st.blockId)) {
          const keptPairs = Object.entries(st.properties)
            .filter(([k]) => criticalStatePropKeys.has(k))
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, v]) => `${k}=${v}`);
          const stateSelector =
            keptPairs.length > 0 && !st.blockId.endsWith("_wire") && !st.blockId.endsWith("_rail")
              ? `${st.blockId}[${keptPairs.join(",")}]`
              : st.blockId;
          redstoneSample.push({ x, y, z, blockId: st.blockId, stateSelector });
        }
      }
    }
  }

  // Test harness blocks at z = harnessZ (triggers setup_<id> at tick 0 -> summons hanging entities & schedules tick200_<id>!)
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

  // Relative coordinate helper from command_block at (cmdX=1, cmdY=1, cmdZ=harnessZ) to build voxel (bx, by, bz) placed at (bx, by+1, bz)
  const rel = (bx: number, by: number, bz: number) => `~${bx - cmdX} ~${by + 1 - cmdY} ~${bz - cmdZ}`;

  // Split entities: non-hanging entities live in StructureTemplate.nbt; BlockAttachedEntities (painting/item_frame)
  // are summoned via relative coords in tick-0 setup_<id>.mcfunction to bypass MC 1.21.5+ StructureTemplate block_pos check!
  const entities: Array<{ blockPos: [Int32, Int32, Int32]; pos: [number, number, number]; nbt: Record<string, unknown> }> = [];
  const entityCountByType = new Map<string, number>();
  const setupLines: string[] = [
    `kill @e[type=minecraft:marker,tag=rb_o_${testId}]`,
    `summon minecraft:marker ~ ~ ~ {Tags:["rb_o_${testId}"]}`,
  ];
  for (const ent of ir.sidecar.entities) {
    const id = ent.meta.id;
    const ap = ent.meta.anchor.pos;
    const raw = ent.rawNbt as Record<string, unknown>;
    if (id === "minecraft:painting") {
      const fByte = Number(raw.facing ?? 0);
      const variant = String(raw.variant ?? "minecraft:kebab").replace(/"/g, "");
      setupLines.push(`summon minecraft:painting ${rel(ap.x, ap.y, ap.z)} {facing:${fByte}b,variant:"${variant}"}`);
      entityCountByType.set(id, (entityCountByType.get(id) ?? 0) + 1);
    } else if (id === "minecraft:item_frame" || id === "minecraft:glow_item_frame") {
      const fByte = Number(raw.Facing ?? 2);
      setupLines.push(`summon ${id} ${rel(ap.x, ap.y, ap.z)} {Facing:${fByte}b,Fixed:0b}`);
      entityCountByType.set(id, (entityCountByType.get(id) ?? 0) + 1);
    } else {
      const shifted = shiftEntityForStructure(raw, 1);
      if (shifted) {
        entities.push(shifted);
        entityCountByType.set(id, (entityCountByType.get(id) ?? 0) + 1);
      }
    }
  }
  setupLines.push(`schedule function renoblock:tick200_${testId} ${setupTicks}t append`);

  const tick200Mcfunction = `execute at @e[type=minecraft:marker,tag=rb_o_${testId},limit=1] run function renoblock:verify_${testId}\n`;

  const nbtRoot = {
    DataVersion: new Int32(ir.dataVersion),
    size: [new Int32(outSx), new Int32(outSy), new Int32(outSz)],
    palette,
    blocks,
    entities,
  };
  const rawNbt = await writeNbt(nbtRoot, { endian: "big", compression: null, bedrockLevel: false });
  const structureNbtGzip = gzipSync(rawNbt);

  // Build verification `.mcfunction` run at tick 200 at the marker anchor (cmdX=1, cmdY=1, cmdZ=harnessZ)!
  const lines: string[] = [
    `scoreboard objectives add rb_err dummy`,
    `scoreboard players set #err rb_err 0`,
    `scoreboard players set #cnt rb_err 0`,
  ];
  let totalChecks = 0;

  // 1. Assert ZERO dropped items (popped paintings/signs/lanterns/torches/redstone/doors!) inside build volume (+2 margin)
  lines.push(
    `execute positioned ~${-2 - cmdX} ~${-cmdY} ~${-2 - cmdZ} if entity @e[type=minecraft:item,dx=${sx + 4},dy=${sy + 4},dz=${sz + 4}] run say [RB-FAIL:${testId}] popped_item_entity_detected`,
  );
  lines.push(
    `execute positioned ~${-2 - cmdX} ~${-cmdY} ~${-2 - cmdZ} if entity @e[type=minecraft:item,dx=${sx + 4},dy=${sy + 4},dz=${sz + 4}] run scoreboard players add #err rb_err 1`,
  );
  totalChecks++;

  // 2. Assert every BlockEntity still present (using exact NBT schema: Items[] vs Book vs RecordItem vs item,
  //    and exempting live hoppers / hopper-drained containers / lit furnaces from static slot-count freeze!)
  for (const be of ir.sidecar.blockEntities) {
    const { x, y, z } = be.pos;
    const idx = voxelIndex(x, y, z, ir.size);
    const blkSpec = ir.presence[idx] === VoxelPresence.BLOCK ? ir.palette[ir.paletteIndices[idx]!]! : null;
    const blkId = blkSpec?.blockId ?? null;
    if (!blkId) continue;
    lines.push(`execute unless block ${rel(x, y, z)} ${blkId} run say [RB-FAIL:${testId}] missing_be_${x}_${y}_${z}_${blkId}`);
    lines.push(`execute unless block ${rel(x, y, z)} ${blkId} run scoreboard players add #err rb_err 1`);
    totalChecks++;
    if (be.meta.isNonEmpty) {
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
          lines.push(`execute unless data block ${rel(x, y, z)} Items[0] run scoreboard players add #err rb_err 1`);
          totalChecks++;
          if (rawItems.length > 1) {
            lines.push(
              `execute unless data block ${rel(x, y, z)} Items[${rawItems.length - 1}] run say [RB-FAIL:${testId}] container_slot_loss_${x}_${y}_${z}_expected_${rawItems.length}`,
            );
            lines.push(
              `execute unless data block ${rel(x, y, z)} Items[${rawItems.length - 1}] run scoreboard players add #err rb_err 1`,
            );
            totalChecks++;
          }
        }
      } else if (rawBe?.Book && typeof rawBe.Book === "object") {
        lines.push(`execute unless data block ${rel(x, y, z)} Book run say [RB-FAIL:${testId}] missing_lectern_book_${x}_${y}_${z}`);
        lines.push(`execute unless data block ${rel(x, y, z)} Book run scoreboard players add #err rb_err 1`);
        totalChecks++;
      } else if (rawBe?.RecordItem && typeof rawBe.RecordItem === "object") {
        lines.push(`execute unless data block ${rel(x, y, z)} RecordItem run say [RB-FAIL:${testId}] missing_jukebox_record_${x}_${y}_${z}`);
        lines.push(`execute unless data block ${rel(x, y, z)} RecordItem run scoreboard players add #err rb_err 1`);
        totalChecks++;
      } else if (rawBe?.item && typeof rawBe.item === "object") {
        lines.push(`execute unless data block ${rel(x, y, z)} item run say [RB-FAIL:${testId}] missing_single_item_${x}_${y}_${z}`);
        lines.push(`execute unless data block ${rel(x, y, z)} item run scoreboard players add #err rb_err 1`);
        totalChecks++;
      }
    }
  }

  // 3. Assert exact entity counts per entity type (paintings, item_frames, armor_stands, mobs!)
  for (const [entId, expectedCount] of entityCountByType.entries()) {
    lines.push(
      `execute positioned ~${-1 - cmdX} ~${-cmdY} ~${-1 - cmdZ} store result score #cnt rb_err if entity @e[type=${entId},dx=${sx + 2},dy=${sy + 2},dz=${sz + 2}]`,
    );
    lines.push(`execute unless score #cnt rb_err matches ${expectedCount}.. run say [RB-FAIL:${testId}] entity_count_drop_${entId}_expected_${expectedCount}`);
    lines.push(`execute unless score #cnt rb_err matches ${expectedCount}.. run scoreboard players add #err rb_err 1`);
    totalChecks++;
  }

  // 4. Assert ALL redstone components (including key orientation/delay/mode properties) & explicitly asserted blocks survived 200 live ticks!
  for (const r of redstoneSample) {
    if (r.blockId === "minecraft:moving_piston" || r.blockId === "minecraft:piston_head") continue;
    lines.push(`execute unless block ${rel(r.x, r.y, r.z)} ${r.stateSelector} run say [RB-FAIL:${testId}] redstone_lost_${r.x}_${r.y}_${r.z}_${r.blockId}`);
    lines.push(`execute unless block ${rel(r.x, r.y, r.z)} ${r.stateSelector} run scoreboard players add #err rb_err 1`);
    totalChecks++;
  }
  for (const a of spec.assertBlocks ?? []) {
    lines.push(`execute unless block ${rel(a.x, a.y, a.z)} ${a.blockId} run say [RB-FAIL:${testId}] reskin_lost_${a.x}_${a.y}_${a.z}_${a.blockId}`);
    lines.push(`execute unless block ${rel(a.x, a.y, a.z)} ${a.blockId} run scoreboard players add #err rb_err 1`);
    totalChecks++;
  }

  // 5. Trigger accept if #err == 0, else trigger fail!
  lines.push(`execute if score #err rb_err matches 0 run setblock ~1 ~ ~ minecraft:redstone_block`);
  lines.push(`execute unless score #err rb_err matches 0 run setblock ~ ~1 ~ minecraft:redstone_block`);

  return {
    testId,
    structureNbtGzip,
    setupMcfunction: setupLines.join("\n") + "\n",
    tick200Mcfunction,
    verifyMcfunction: lines.join("\n") + "\n",
    totalChecks,
  };
}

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
    // Strict attribute word-boundary so `classname="..."` NEVER hijacks `name="..."`!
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
      failureMessage = rawMsg; // Preserve empty string on bare `<failure/>` so judge rejects empty negative failures!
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

  // Detect truncated/unclosed trailing `<testcase` tags so malformed XML can NEVER slip past as clean!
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

export function evaluateJunitCasesAgainstPlan(
  parsedCases: readonly ReturnType<typeof parseJunitXml>[number][],
  plannedSpecs: ReadonlyArray<{ readonly testId: string; readonly expectPass: boolean; readonly expectedFailureMatch?: string }>,
): { readonly passed: boolean; readonly cases: readonly GameTestCaseResult[] } {
  const planById = new Map(plannedSpecs.map((p) => [p.testId, p]));
  const seenIds = new Set<string>();
  const cases: GameTestCaseResult[] = [];
  let hasIntegrityIssue = false;

  for (const c of parsedCases) {
    const cleanId = c.name.replace(/^renoblock:/, "").split("/")[0]!;
    const plan = planById.get(cleanId);
    if (!plan) {
      hasIntegrityIssue = true;
      cases.push({
        testId: cleanId,
        status: c.status === "error" ? "error" : "unexpected",
        passed: false,
        expectedPass: false,
        matchesExpectation: false,
        durationSec: c.durationSec,
        failureMessage: c.failureMessage || `Unexpected testcase "${cleanId}" not in planned suite`,
      });
      continue;
    }
    if (seenIds.has(cleanId)) {
      hasIntegrityIssue = true;
      cases.push({
        testId: cleanId,
        status: "duplicate",
        passed: false,
        expectedPass: plan.expectPass,
        matchesExpectation: false,
        durationSec: c.durationSec,
        failureMessage: `Duplicate testcase "${cleanId}" in junit.xml`,
      });
      continue;
    }
    seenIds.add(cleanId);

    // Errors, skipped tests, timeouts, and empty `<failure/>` NEVER satisfy negative-control expectations!
    let matchesExpectation = false;
    if (c.status === "passed") {
      matchesExpectation = plan.expectPass === true;
    } else if (c.status === "failed") {
      if (plan.expectPass === false) {
        const msg = (c.failureMessage ?? "").trim();
        if (msg.length > 0 && !TIMEOUT_FAILURE_RE.test(msg)) {
          matchesExpectation = plan.expectedFailureMatch
            ? msg.includes(plan.expectedFailureMatch)
            : msg.includes(`FAIL:${cleanId}`);
        }
      }
    }

    cases.push({
      testId: cleanId,
      status: c.status,
      passed: c.passed,
      expectedPass: plan.expectPass,
      matchesExpectation,
      durationSec: c.durationSec,
      ...(c.failureMessage ? { failureMessage: c.failureMessage } : {}),
    });
  }

  for (const plan of plannedSpecs) {
    if (!seenIds.has(plan.testId)) {
      hasIntegrityIssue = true;
      cases.push({
        testId: plan.testId,
        status: "missing",
        passed: false,
        expectedPass: plan.expectPass,
        matchesExpectation: false,
        durationSec: 0,
        failureMessage: `Planned testcase "${plan.testId}" missing from junit.xml`,
      });
    }
  }

  const allMatched = !hasIntegrityIssue && cases.length === plannedSpecs.length && cases.every((c) => c.matchesExpectation);
  return { passed: allMatched, cases };
}

/**
 * Runs Java 21 + Minecraft 1.21.11 official headless GameTest (`net.minecraft.gametest.Main`)
 * for 200 live ticks (10 in-game seconds) on 1 or more builds in a single fast JVM boot!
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
  readonly log?: (msg: string) => void;
}): Promise<HeadlessGameTestSummary> {
  const log = opts.log ?? (() => {});
  const setupTicks = opts.setupTicks ?? 200;
  const maxTicks = opts.maxTicks ?? setupTicks + 40;
  const workDir = path.resolve(opts.workDir);
  const packsRoot = path.join(workDir, "packs");
  const packDir = path.join(packsRoot, "renoblock_gametest");
  const universeDir = path.join(workDir, "universe");
  const junitXmlPath = path.join(workDir, "junit.xml");

  fs.rmSync(packsRoot, { recursive: true, force: true });
  fs.rmSync(universeDir, { recursive: true, force: true });
  fs.rmSync(junitXmlPath, { force: true });

  const structDir = path.join(packDir, "data", "renoblock", "structure");
  const funcDir = path.join(packDir, "data", "renoblock", "function");
  const envDir = path.join(packDir, "data", "renoblock", "test_environment");
  const instDir = path.join(packDir, "data", "renoblock", "test_instance");
  fs.mkdirSync(structDir, { recursive: true });
  fs.mkdirSync(funcDir, { recursive: true });
  fs.mkdirSync(envDir, { recursive: true });
  fs.mkdirSync(instDir, { recursive: true });

  // Minecraft 1.21.11 data pack format (pack_format 94 / min_format 88..max_format 99)
  fs.writeFileSync(
    path.join(packDir, "pack.mcmeta"),
    JSON.stringify(
      {
        pack: {
          description: "Renoblock 200-tick Headless GameTest Suite",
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

  const plannedSpecs: Array<{ testId: string; expectPass: boolean; expectedFailureMatch?: string }> = [];
  const plannedIds = new Set<string>();
  for (const b of opts.builds) {
    const built = await buildGameTestStructureAndFunction(b, setupTicks);
    if (plannedIds.has(built.testId)) {
      throw new Error(`Duplicate sanitized GameTest ID "${built.testId}" in suite`);
    }
    plannedIds.add(built.testId);
    plannedSpecs.push({
      testId: built.testId,
      expectPass: b.expectPass ?? true,
      ...(b.expectedFailureMatch ? { expectedFailureMatch: b.expectedFailureMatch } : {}),
    });
    fs.writeFileSync(path.join(structDir, `${built.testId}.nbt`), built.structureNbtGzip);
    fs.writeFileSync(path.join(funcDir, `setup_${built.testId}.mcfunction`), built.setupMcfunction);
    fs.writeFileSync(path.join(funcDir, `tick200_${built.testId}.mcfunction`), built.tick200Mcfunction);
    fs.writeFileSync(path.join(funcDir, `verify_${built.testId}.mcfunction`), built.verifyMcfunction);
    fs.writeFileSync(
      path.join(instDir, `${built.testId}.json`),
      JSON.stringify(
        {
          type: "minecraft:block_based",
          environment: "renoblock:renoblock_env",
          structure: `renoblock:${built.testId}`,
          max_ticks: maxTicks,
          setup_ticks: 2,
          required: true,
        },
        null,
        2,
      ),
    );
    log(`[gametest] Packaged test "renoblock:${built.testId}" (${built.totalChecks} live assertions @ ${setupTicks} ticks)`);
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
  log(`[gametest] Launching headless MC 1.21.11 GameTest JVM...`);

  const runLogPath = path.join(workDir, "gametest_stdout.log");
  const timeoutMs = opts.timeoutMs ?? 240_000;

  const { stdout, stderr, exitCode } = await new Promise<{ stdout: string; stderr: string; exitCode: number | null }>(
    (resolve, reject) => {
      const child = spawn(javaBin, args, { cwd: workDir, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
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
  const evaluated = evaluateJunitCasesAgainstPlan(parsedCases, plannedSpecs);
  const expectAllPass = plannedSpecs.every((p) => p.expectPass);
  const exitCodeOk = expectAllPass ? exitCode === 0 : exitCode === 0 || exitCode === 1;
  // Reflect actual ticks observed when any test timed out early instead of misreporting planned setupTicks!
  let ticksRun = setupTicks;
  for (const c of evaluated.cases) {
    if (c.status === "timeout" && c.failureMessage) {
      const tm = TIMEOUT_FAILURE_RE.exec(c.failureMessage);
      if (tm && tm[1]) {
        ticksRun = Math.min(ticksRun, Number(tm[1]));
      }
    }
  }
  const passed = evaluated.passed && exitCodeOk;
  return {
    passed,
    engine: "gametest",
    ticksRun,
    plannedTicks: setupTicks,
    cases: evaluated.cases,
    junitXmlPath,
    notes: `MC 1.21.11 official headless GameTest (planned=${setupTicks}t, observed=${ticksRun}t): ${evaluated.cases.filter((c) => c.matchesExpectation).length}/${plannedSpecs.length} cases matched expectations (exitCode=${exitCode}).`,
  };
}
