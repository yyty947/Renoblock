import { parentPort } from "node:worker_threads";
import type { DimensionId, WorldMapRenderMode, WorldMapZoomLevel } from "@renoblock/contracts";
import { renderWorldMapTile } from "@renoblock/io";
import {
  buildWorldMapPalette,
  createResourceStack,
  loadPackLayer,
  type PackAssetLayer,
  type ResolvedResourceStack,
  type WorldMapPalette,
} from "@renoblock/render";

export interface TileWorkerRenderRequest {
  readonly type: "render_tile";
  readonly reqId: number;
  readonly worldDir: string;
  readonly dimensionId: DimensionId;
  readonly dataVersion?: number;
  readonly tileX: number;
  readonly tileZ: number;
  readonly zoomLevel: WorldMapZoomLevel;
  readonly mode: WorldMapRenderMode;
  readonly cutY?: number;
  readonly includeTopTex: boolean;
  readonly packFingerprint: string;
  readonly vanillaCacheZipPath?: string;
  readonly customPackPaths: readonly string[];
  readonly uncommittedEntries?: readonly (readonly [string, string | null])[];
}

export interface TileWorkerTopAtlasRequest {
  readonly type: "build_top_atlas";
  readonly reqId: number;
  readonly packFingerprint: string;
  readonly vanillaCacheZipPath?: string;
  readonly customPackPaths: readonly string[];
}

export type TileWorkerRequest = TileWorkerRenderRequest | TileWorkerTopAtlasRequest;

export interface TileWorkerRenderResponse {
  readonly type: "tile_result";
  readonly reqId: number;
  readonly ok: boolean;
  readonly binaryBuffer?: ArrayBuffer;
  readonly sampledChunkCount?: number;
  readonly populatedPixelCount?: number;
  readonly elapsedMs?: number;
  readonly error?: string;
}

export interface TileWorkerTopAtlasResponse {
  readonly type: "top_atlas_result";
  readonly reqId: number;
  readonly ok: boolean;
  readonly binaryBuffer?: ArrayBuffer;
  readonly layerCount?: number;
  readonly error?: string;
}

export type TileWorkerResponse = TileWorkerRenderResponse | TileWorkerTopAtlasResponse;

const MAX_WORKER_PALETTES = 4;
const paletteCache = new Map<string, WorldMapPalette>();

function getOrBuildPalette(
  packFingerprint: string,
  vanillaCacheZipPath: string | undefined,
  customPackPaths: readonly string[],
): WorldMapPalette {
  const existing = paletteCache.get(packFingerprint);
  if (existing) {
    // LRU promote
    paletteCache.delete(packFingerprint);
    paletteCache.set(packFingerprint, existing);
    return existing;
  }

  let stack: ResolvedResourceStack;
  if (vanillaCacheZipPath) {
    stack = createResourceStack(vanillaCacheZipPath, customPackPaths);
  } else {
    const vanillaLayer: PackAssetLayer = { label: "procedural-fallback", files: new Map() };
    const customLayers = customPackPaths.map((p) => loadPackLayer(p));
    const mergedFiles = new Map<string, Uint8Array>();
    const overriddenPaths = new Set<string>();
    for (const pack of customLayers) {
      for (const [k, v] of pack.files.entries()) {
        mergedFiles.set(k, v);
        overriddenPaths.add(k);
      }
    }
    stack = { vanilla: vanillaLayer, customPacks: customLayers, mergedFiles, overriddenPaths };
  }

  const palette = buildWorldMapPalette(stack);
  while (paletteCache.size >= MAX_WORKER_PALETTES) {
    const oldest = paletteCache.keys().next().value;
    if (oldest === undefined) break;
    paletteCache.delete(oldest);
  }
  paletteCache.set(packFingerprint, palette);
  return palette;
}

function toOwnedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

const port = parentPort;
if (port) {
  port.on("message", (msg: TileWorkerRequest) => {
    void (async () => {
      if (msg.type === "build_top_atlas") {
        try {
          const palette = getOrBuildPalette(
            msg.packFingerprint,
            msg.vanillaCacheZipPath,
            msg.customPackPaths,
          );
          const buf = toOwnedArrayBuffer(palette.topAtlasBinary);
          const res: TileWorkerTopAtlasResponse = {
            type: "top_atlas_result",
            reqId: msg.reqId,
            ok: true,
            binaryBuffer: buf,
            layerCount: palette.topAtlas.layerCount,
          };
          port.postMessage(res, [buf]);
        } catch (err) {
          const res: TileWorkerTopAtlasResponse = {
            type: "top_atlas_result",
            reqId: msg.reqId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
          port.postMessage(res);
        }
        return;
      }

      if (msg.type === "render_tile") {
        try {
          const palette = getOrBuildPalette(
            msg.packFingerprint,
            msg.vanillaCacheZipPath,
            msg.customPackPaths,
          );
          const uncommittedDeltas =
            msg.uncommittedEntries && msg.uncommittedEntries.length > 0
              ? new Map<string, string | null>(msg.uncommittedEntries)
              : undefined;
          const rendered = await renderWorldMapTile({
            worldDir: msg.worldDir,
            dimensionId: msg.dimensionId,
            dataVersion: msg.dataVersion,
            tileX: msg.tileX,
            tileZ: msg.tileZ,
            zoomLevel: msg.zoomLevel,
            mode: msg.mode,
            cutY: msg.cutY,
            includeTopTex: msg.includeTopTex,
            visualResolver: palette.resolveVisual,
            uncommittedDeltas,
          });
          const buf = toOwnedArrayBuffer(rendered.binary);
          const res: TileWorkerRenderResponse = {
            type: "tile_result",
            reqId: msg.reqId,
            ok: true,
            binaryBuffer: buf,
            sampledChunkCount: rendered.sampledChunkCount,
            populatedPixelCount: rendered.populatedPixelCount,
            elapsedMs: rendered.elapsedMs,
          };
          port.postMessage(res, [buf]);
        } catch (err) {
          const res: TileWorkerRenderResponse = {
            type: "tile_result",
            reqId: msg.reqId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
          port.postMessage(res);
        }
      }
    })();
  });
}
