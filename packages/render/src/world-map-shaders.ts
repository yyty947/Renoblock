import { SHARED_DAY_NIGHT_LIGHTING_GLSL } from "./shaders.js";

/**
 * Pure browser-safe WebGL2 GLSL 300 es 2D World-Map Shaders & `RBTA` Top-Atlas Binary Codec (D-34).
 * ZERO Node.js imports — exported directly from `@renoblock/render/browser` and `@renoblock/render`.
 *
 * Visual pipeline (single-pass GPU shader, zero double-shading):
 *   1. Void/empty discard (`surfaceY <= -32000` or `color.a < 0.01`)
 *   2. Feature A flat-to-real-texture fade-in (`smoothstep(4.0, 12.0, uPxPerBlock)`) BEFORE lighting/shading
 *   3. Beer-Lambert per-channel water depth absorption + weak seabed slope shading (`x0.35`)
 *   4. Directional NW hillshade (clamped `[-8, 8]` central difference, warm-sun / cool-shadow dual tint,
 *      attenuated to `0.35` weight at night) + lightweight 2D Contact AO (`0.86..1.0`)
 *   5. Shared Day/Night & warm-torch lighting (`SHARED_DAY_NIGHT_LIGHTING_GLSL`, 1:1 with 3D viewport)
 *   6. 3-tier chunk eligibility diagonal hatching (`yellow=2u` amber, `red=3u` crimson)
 */

export type WorldMapBlockKind = "solid" | "air" | "water" | "glass" | "seagrass" | "foliage";

export interface WorldMapBlockVisual {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
  readonly topTexIndex: number; // 0 = flat fallback, 1..N = top atlas layer
  readonly emission: number; // 0..15
  readonly kind: WorldMapBlockKind;
}

export interface WorldMapTopAtlasData {
  readonly tileRes: number; // default 16
  readonly layerCount: number;
  readonly rgbaBytes: Uint8Array; // length = layerCount * tileRes * tileRes * 4
  readonly blockToLayer: Readonly<Record<string, number>>;
}

export const WORLD_MAP_TOP_ATLAS_MAGIC = "RBTA";
export const WORLD_MAP_TOP_ATLAS_MAGIC_U32 = 0x41544252; // "RBTA" little-endian
export const WORLD_MAP_TOP_ATLAS_VERSION = 1;
export const WORLD_MAP_TOP_ATLAS_HEADER_BYTES = 16;

/**
 * Alpha value `254` in `uTopTexArray` marks a biome-tinted multiplicative detail layer
 * (mean-normalized around `128 = 0.5` so `baseColor.rgb * (topSample.rgb * 2.0)` preserves
 * exact per-biome tinting on `grass_block`, `oak_leaves`, etc. without grayscale washout!).
 */
export const WORLD_MAP_TOP_ATLAS_TINT_ALPHA = 254;

/**
 * Encodes `WorldMapTopAtlasData` into a compact browser-safe `RBTA` binary buffer:
 *   [0..3]   ASCII magic "RBTA"
 *   [4..7]   uint32LE version (1)
 *   [8..9]   uint16LE tileRes (e.g. 16)
 *   [10..11] uint16LE layerCount (layer 0 reserved for flat fallback; 1..N-1 textures)
 *   [12..15] uint32LE reserved (0)
 *   [16..]   raw RGBA8 bytes (`layerCount * tileRes * tileRes * 4`)
 */
export function encodeWorldMapTopAtlasBinary(atlas: WorldMapTopAtlasData): Uint8Array {
  const { tileRes, layerCount, rgbaBytes } = atlas;
  if (!Number.isInteger(tileRes) || tileRes <= 0 || tileRes > 0xffff) {
    throw new RangeError(`Invalid RBTA tileRes: ${tileRes}`);
  }
  if (!Number.isInteger(layerCount) || layerCount < 0 || layerCount > 0xffff) {
    throw new RangeError(`Invalid RBTA layerCount: ${layerCount}`);
  }
  const expectedBytes = layerCount * tileRes * tileRes * 4;
  if (rgbaBytes.byteLength !== expectedBytes) {
    throw new RangeError(`RBTA rgbaBytes length mismatch: ${rgbaBytes.byteLength} !== ${expectedBytes}`);
  }

  const out = new Uint8Array(WORLD_MAP_TOP_ATLAS_HEADER_BYTES + expectedBytes);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out[0] = 0x52; // 'R'
  out[1] = 0x42; // 'B'
  out[2] = 0x54; // 'T'
  out[3] = 0x41; // 'A'
  dv.setUint32(4, WORLD_MAP_TOP_ATLAS_VERSION, true);
  dv.setUint16(8, tileRes, true);
  dv.setUint16(10, layerCount, true);
  dv.setUint32(12, 0, true);
  out.set(rgbaBytes, WORLD_MAP_TOP_ATLAS_HEADER_BYTES);
  return out;
}

/**
 * Decodes an `RBTA` binary buffer in browser or Node into `WorldMapTopAtlasData`
 * ready for direct `gl.texImage3D(gl.TEXTURE_2D_ARRAY, ..., rgbaBytes)` upload.
 */
export function decodeWorldMapTopAtlasBinary(bytes: ArrayBuffer | Uint8Array): WorldMapTopAtlasData {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (u8.byteLength < WORLD_MAP_TOP_ATLAS_HEADER_BYTES) {
    throw new RangeError(`Truncated RBTA top-atlas buffer (${u8.byteLength}B)`);
  }
  if (u8[0] !== 0x52 || u8[1] !== 0x42 || u8[2] !== 0x54 || u8[3] !== 0x41) {
    throw new RangeError("Invalid RBTA magic (expected RBTA)");
  }
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const version = dv.getUint32(4, true);
  if (version !== WORLD_MAP_TOP_ATLAS_VERSION) {
    throw new RangeError(`Unsupported RBTA version: ${version}`);
  }
  const tileRes = dv.getUint16(8, true);
  const layerCount = dv.getUint16(10, true);
  if (tileRes <= 0) {
    throw new RangeError(`Invalid RBTA tileRes: ${tileRes}`);
  }
  const expectedBytes = layerCount * tileRes * tileRes * 4;
  if (u8.byteLength < WORLD_MAP_TOP_ATLAS_HEADER_BYTES + expectedBytes) {
    throw new RangeError(
      `Truncated RBTA payload: expected ${WORLD_MAP_TOP_ATLAS_HEADER_BYTES + expectedBytes}B, got ${u8.byteLength}B`,
    );
  }
  const rgbaBytes = u8.slice(
    WORLD_MAP_TOP_ATLAS_HEADER_BYTES,
    WORLD_MAP_TOP_ATLAS_HEADER_BYTES + expectedBytes,
  );
  return {
    tileRes,
    layerCount,
    rgbaBytes,
    blockToLayer: {},
  };
}

export const WORLD_MAP_HEADER_UNIFORMS = {
  rectNdc: "uRectNdc",
  presenceTex: "uPresenceTex",
  nightMix: "uNightMix",
  showGrid: "uShowGrid",
  pxPerChunk: "uPxPerChunk",
} as const;

export const WORLD_MAP_TILE_UNIFORMS = {
  rectNdc: "uRectNdc",
  colorTex: "uColorTex",
  heightTex: "uHeightTex",
  lightTex: "uLightTex",
  topTexMeta: "uTopTexMeta",
  topTexArray: "uTopTexArray",
  eligTex: "uEligTex",
  tileSize: "uTileSize",
  zoomLevel: "uZoomLevel",
  pxPerBlock: "uPxPerBlock",
  hasTopAtlas: "uHasTopAtlas",
  nightMix: "uNightMix",
  nightTemp: "uNightTemp",
  dayLightMix: "uDayLightMix",
  dimensionHasSkyLight: "uDimensionHasSkyLight",
  showEligibility: "uShowEligibility",
  overlayMode: "uOverlayMode",
} as const;

export const WORLD_MAP_HEADER_VERTEX_SHADER = `#version 300 es
precision highp float;
layout(location=0) in vec2 aPos; // unit quad [0..1] x [0..1]: (0,0)=NW, (1,1)=SE
uniform vec4 uRectNdc; // (ndcOriginX, ndcOriginY, ndcSpanX, ndcSpanY)
out vec2 vTexCoord;
void main() {
  vTexCoord = aPos;
  vec2 ndc = uRectNdc.xy + aPos * uRectNdc.zw;
  gl_Position = vec4(ndc, 0.0, 1.0);
}`;

export const WORLD_MAP_HEADER_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
in vec2 vTexCoord;
uniform usampler2D uPresenceTex; // 32x32 R8UI bitmap per .mca region (0 = empty, >0 = populated chunk)
uniform float uNightMix; // 0 = Day, 1 = Night
uniform float uShowGrid; // 0..1 subtle chunk & region grid
uniform float uPxPerChunk; // screen pixels per 16x16 chunk
out vec4 outColor;
void main() {
  ivec2 gridSize = max(ivec2(1), textureSize(uPresenceTex, 0));
  ivec2 cell = clamp(ivec2(floor(vTexCoord * vec2(gridSize))), ivec2(0), gridSize - ivec2(1));
  uint present = texelFetch(uPresenceTex, cell, 0).r;
  if (present == 0u) discard;

  float nm = clamp(uNightMix, 0.0, 1.0);
  // Soft cartographic silhouette fill that matches Day/Night map backdrop cleanly
  vec3 dayFill = vec3(0.30, 0.43, 0.39);
  vec3 nightFill = vec3(0.11, 0.16, 0.25);
  vec3 col = mix(dayFill, nightFill, nm);

  // Subtle checkerboard micro-variation between adjacent populated chunks
  float checker = float((cell.x + cell.y) & 1);
  col *= mix(0.975, 1.025, checker);

  if (uShowGrid > 0.01) {
    float pxChunk = max(uPxPerChunk, 0.5);
    vec2 chunkFrac = fract(vTexCoord * vec2(gridSize));
    float chunkEdge = min(min(chunkFrac.x, 1.0 - chunkFrac.x), min(chunkFrac.y, 1.0 - chunkFrac.y));
    float chunkLine = 1.0 - smoothstep(0.0, 1.25 / pxChunk, chunkEdge);
    float chunkGridAlpha = uShowGrid * smoothstep(3.0, 10.0, pxChunk) * 0.22;

    float pxRegion = pxChunk * float(gridSize.x);
    float regionEdge = min(min(vTexCoord.x, 1.0 - vTexCoord.x), min(vTexCoord.y, 1.0 - vTexCoord.y));
    float regionLine = 1.0 - smoothstep(0.0, 1.5 / max(pxRegion, 1.0), regionEdge);
    float regionGridAlpha = uShowGrid * smoothstep(16.0, 48.0, pxRegion) * 0.32;

    vec3 gridCol = mix(vec3(0.56, 0.68, 0.64), vec3(0.28, 0.39, 0.56), nm);
    col = mix(col, gridCol, clamp(chunkLine * chunkGridAlpha + regionLine * regionGridAlpha, 0.0, 0.55));
  }

  outColor = vec4(col, 0.94);
}`;

export const WORLD_MAP_TILE_VERTEX_SHADER = `#version 300 es
precision highp float;
layout(location=0) in vec2 aPos; // unit quad [0..1] x [0..1]: (0,0)=NW, (1,1)=SE
uniform vec4 uRectNdc; // (ndcOriginX, ndcOriginY, ndcSpanX, ndcSpanY)
out vec2 vTexCoord;
void main() {
  vTexCoord = aPos;
  vec2 ndc = uRectNdc.xy + aPos * uRectNdc.zw;
  gl_Position = vec4(ndc, 0.0, 1.0);
}`;

export const WORLD_MAP_TILE_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp int;
precision highp isampler2D;
precision highp usampler2D;
precision highp sampler2DArray;

in vec2 vTexCoord;

uniform sampler2D uColorTex; // RGBA8 unshaded base color
uniform isampler2D uHeightTex; // RG16I: r = surfaceY, g = seabedY, -32768 = empty
uniform sampler2D uLightTex; // LINEAR RG8: r = blockLight/15, g = skyLight/15
uniform usampler2D uTopTexMeta; // R16UI: topTexIndex (0 = flat fallback, 1..N = atlas layer)
uniform sampler2DArray uTopTexArray; // RGBA8 16x16xN top-face textures (NEAREST)
uniform usampler2D uEligTex; // R8UI 16x16: 0=empty, 1=green, 2=yellow, 3=red

uniform float uTileSize; // 256.0
uniform float uZoomLevel; // 1, 2, 4, 8, 16
uniform float uPxPerBlock; // screen pixels per single Minecraft block
uniform float uHasTopAtlas; // 0.0 or 1.0

uniform float uNightMix; // 0..1 (shared with 3D viewport)
uniform float uNightTemp; // -1..1 (shared with 3D viewport)
uniform float uDayLightMix; // 0..1 (shared with 3D viewport)
uniform float uDimensionHasSkyLight; // 1.0 overworld, 0.0 nether/end

uniform float uShowEligibility; // 0..1
uniform int uOverlayMode; // 0 = normal, 1 = shade-off debug

out vec4 outColor;

${SHARED_DAY_NIGHT_LIGHTING_GLSL}

int sampleSurfaceY(ivec2 coord, int fallbackY, int tileMax) {
  ivec2 c = clamp(coord, ivec2(0), ivec2(tileMax));
  int h = texelFetch(uHeightTex, c, 0).r;
  return (h <= -32000) ? fallbackY : h;
}

int sampleSeabedY(ivec2 coord, int fallbackY, int tileMax) {
  ivec2 c = clamp(coord, ivec2(0), ivec2(tileMax));
  ivec2 hg = texelFetch(uHeightTex, c, 0).rg;
  return (hg.r <= -32000) ? fallbackY : hg.g;
}

void main() {
  int tileMax = max(0, int(uTileSize) - 1);
  vec2 texelPos = vTexCoord * uTileSize;
  ivec2 p = clamp(ivec2(floor(texelPos)), ivec2(0), ivec2(tileMax));

  // Keep screen-space derivatives and hardware Mipmap sampling in uniform control flow
  // BEFORE discard so 2x2 GPU fragment quads never glitch along unloaded/void chunk edges.
  float texelsPerFrag = max(length(dFdx(texelPos)), length(dFdy(texelPos)));
  vec4 mipSample = texture(uColorTex, vTexCoord);
  vec4 exactColor = texelFetch(uColorTex, p, 0);

  ivec2 hCenter = texelFetch(uHeightTex, p, 0).rg;
  int surfaceY = hCenter.r;
  int seabedY = hCenter.g;

  // 1) Empty / void cells: discard cleanly using pixel-exact height & alpha
  if (surfaceY <= -32000 || exactColor.a < 0.01) discard;

  // Use hardware trilinear Mipmap when minifying (anti-moiré) with void-edge un-premultiplication;
  // keep pixel-exact texelFetch at 1:1 / magnification for razor-sharp Minecraft block edges.
  vec4 baseColor = exactColor;
  if (texelsPerFrag > 1.02) {
    vec3 mipRgb = (mipSample.a > 0.01) ? clamp(mipSample.rgb / mipSample.a, 0.0, 1.0) : exactColor.rgb;
    baseColor = vec4(mipRgb, exactColor.a);
  }

  int waterDepth = max(0, surfaceY - seabedY);
  vec3 albedo = baseColor.rgb;

  // 5) Feature A: seamless flat-to-real-texture fade-in BEFORE lighting & hillshade (zero double-shading!)
  float texMix = uHasTopAtlas * smoothstep(4.0, 12.0, uPxPerBlock);
  uint topIdx = texelFetch(uTopTexMeta, p, 0).r;
  int atlasLayers = textureSize(uTopTexArray, 0).z;
  if (texMix > 0.001 && topIdx > 0u && int(topIdx) < atlasLayers && waterDepth == 0) {
    vec4 topSample = texture(uTopTexArray, vec3(fract(vTexCoord * uTileSize * uZoomLevel), float(topIdx)));
    vec3 topRgb = albedo;
    if (topSample.a > 0.9985) {
      // Direct pre-colored opaque top texture (stone, planks, bricks, terracotta, etc.)
      topRgb = topSample.rgb;
    } else if (topSample.a > 0.990) {
      // Alpha 254 sentinel: biome-tinted multiplicative detail texture (grass_block, oak_leaves, etc.)
      topRgb = clamp(albedo * (topSample.rgb * 2.0), 0.0, 1.0);
    } else if (topSample.a > 0.05) {
      // Translucent top texture (stained glass, ice) softly blended over pre-composited baseColor
      topRgb = mix(albedo, topSample.rgb, topSample.a);
    } else {
      // Cutout transparent pixel (leaves/foliage holes) keeps cohesive darkened canopy backdrop
      topRgb = albedo * 0.80;
    }
    albedo = mix(albedo, topRgb, texMix);
  }

  float nm = clamp(uNightMix, 0.0, 1.0);
  // Attenuate hillshade to 0.35 weight at night so night cliffs never crush black
  float hillWeight = mix(1.0, 0.35, nm);
  vec3 sunDir = normalize(vec3(-0.70, 1.35, -0.70)); // NW sun (-X, +Y, -Z)
  float verticalScale = 2.4 * sqrt(max(uZoomLevel, 1.0));

  // Shared 4-neighbor surface heights for NW hillshade & lightweight 2D Contact AO
  int hW = sampleSurfaceY(p + ivec2(-1, 0), surfaceY, tileMax);
  int hE = sampleSurfaceY(p + ivec2( 1, 0), surfaceY, tileMax);
  int hN = sampleSurfaceY(p + ivec2( 0,-1), surfaceY, tileMax);
  int hS = sampleSurfaceY(p + ivec2( 0, 1), surfaceY, tileMax);

  // 3) Lightweight 2D Contact AO: 4-neighbor concavity check -> [0.86 .. 1.0]
  float occ =
    clamp(float(max(0, hW - surfaceY)) / 4.0, 0.0, 1.0) +
    clamp(float(max(0, hE - surfaceY)) / 4.0, 0.0, 1.0) +
    clamp(float(max(0, hN - surfaceY)) / 4.0, 0.0, 1.0) +
    clamp(float(max(0, hS - surfaceY)) / 4.0, 0.0, 1.0);
  float contactAo = 1.0 - (occ * 0.25) * 0.14;
  float nightAttenAo = mix(1.0, contactAo, mix(1.0, 0.55, nm));

  vec3 rgb = albedo;
  if (waterDepth > 0) {
    // 4) Water rendering: Beer-Lambert per-channel absorption + weak seabed slope shading (x0.35)
    float depth = float(waterDepth);
    vec3 transmittance = exp(-vec3(0.14, 0.075, 0.045) * depth);
    float sbShade = 1.0;
    if (uOverlayMode == 0) {
      int sbW = sampleSeabedY(p + ivec2(-1, 0), seabedY, tileMax);
      int sbE = sampleSeabedY(p + ivec2( 1, 0), seabedY, tileMax);
      int sbN = sampleSeabedY(p + ivec2( 0,-1), seabedY, tileMax);
      int sbS = sampleSeabedY(p + ivec2( 0, 1), seabedY, tileMax);
      float sbDx = clamp(float(sbE - sbW) * 0.5, -8.0, 8.0);
      float sbDz = clamp(float(sbS - sbN) * 0.5, -8.0, 8.0);
      vec3 sbNormal = normalize(vec3(-sbDx, verticalScale, -sbDz));
      float sbDelta = clamp((dot(sbNormal, sunDir) - sunDir.y) * 1.45, -0.42, 0.34);
      sbShade = 1.0 + sbDelta * 0.35 * hillWeight;
    }
    vec3 seabedLit = albedo * sbShade;
    vec3 deepWaterTint = mix(vec3(0.05, 0.17, 0.33), albedo * vec3(0.24, 0.44, 0.60), 0.35);
    rgb = seabedLit * transmittance + deepWaterTint * (vec3(1.0) - transmittance);
    if (uOverlayMode == 0) {
      // Subtle overhang contact shadow along docks, bridges & steep riverbanks
      rgb *= mix(1.0, nightAttenAo, 0.35);
    }
  } else if (uOverlayMode == 0) {
    // 2) Directional NW hillshade (central difference clamped [-8, 8], warm-sun / cool-shadow dual tint)
    float dx = clamp(float(hE - hW) * 0.5, -8.0, 8.0);
    float dz = clamp(float(hS - hN) * 0.5, -8.0, 8.0);
    vec3 surfNormal = normalize(vec3(-dx, verticalScale, -dz));
    float hillDelta = clamp((dot(surfNormal, sunDir) - sunDir.y) * 1.45, -0.42, 0.34);
    vec3 rawHillTint = hillDelta >= 0.0
      ? vec3(1.0 + hillDelta * 0.62, 1.0 + hillDelta * 0.56, 1.0 + hillDelta * 0.42)
      : vec3(1.0 + hillDelta * 0.72, 1.0 + hillDelta * 0.62, 1.0 + hillDelta * 0.42);
    vec3 hillTint = mix(vec3(1.0), rawHillTint, hillWeight);
    rgb *= hillTint * nightAttenAo;
  }

  // 6) Shared Day/Night lighting with LINEAR-sampled uLightTex (blockLight, skyLight * uDimensionHasSkyLight)
  vec2 halfTexel = vec2(0.5 / max(uTileSize, 1.0));
  vec2 lightUv = clamp(vTexCoord, halfTexel, vec2(1.0) - halfTexel);
  vec2 lightSample = texture(uLightTex, lightUv).rg;
  float bl = lightSample.r;
  float sky = lightSample.g * uDimensionHasSkyLight;
  rgb = applySharedDayNightLighting(rgb, bl, sky);

  // 7) 3-tier chunk eligibility hatching (yellow = 2u amber, red = 3u crimson)
  if (uShowEligibility > 0.5) {
    ivec2 eligSize = max(ivec2(1), textureSize(uEligTex, 0));
    ivec2 eligCoord = clamp(ivec2(floor(vTexCoord * vec2(eligSize))), ivec2(0), eligSize - ivec2(1));
    uint elig = texelFetch(uEligTex, eligCoord, 0).r;
    if (elig == 2u || elig == 3u) {
      float diag = mod(gl_FragCoord.x + gl_FragCoord.y, 12.0);
      float stripe = step(diag, 4.0);
      vec3 hatchCol = (elig == 2u)
        ? vec3(0.96, 0.72, 0.16)
        : vec3(0.92, 0.24, 0.28);
      float washAlpha = (elig == 2u) ? 0.10 : 0.15;
      float stripeAlpha = (elig == 2u) ? 0.30 : 0.42;
      rgb = mix(rgb, hatchCol, mix(washAlpha, stripeAlpha, stripe));
    }
  }

  outColor = vec4(clamp(rgb, 0.0, 1.0), 1.0);
}`;
