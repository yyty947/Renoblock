/**
 * Shared WebGL2 GLSL 300 es Shaders (@renoblock/render/shaders, D-20):
 * Shared identically by headless `webgl-host.ts` and browser `packages/web` so
 * 0ms Day/Night warm-light switching (`aLight` + `uNightMix`), GPU clipping (`uClipMin`/`uClipMax`),
 * and Curtain Compare (`uOffset`) stay 100% visually identical with zero shader duplication.
 */

export const VOXEL_VERTEX_SHADER = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in vec2 aUv;
layout(location=2) in vec4 aCol;
layout(location=3) in vec2 aLight; // x = blockLight [0..1], y = skyLight [0..1]
layout(location=4) in vec3 aNorm;  // unit outward face normal (pulls clip test 0.002 inward so coplanar ceiling/floor boundaries clip cleanly!)
uniform mat4 uMvp;
uniform vec3 uOffset;
out vec2 vUv;
out vec4 vCol;
out vec2 vLight;
out vec3 vWorldPos;
void main() {
  vec3 wp = aPos + uOffset;
  vUv = aUv;
  vCol = aCol;
  vLight = aLight;
  vWorldPos = wp - aNorm * 0.002;
  gl_Position = uMvp * vec4(wp, 1.0);
}`;

/**
 * Shared WebGL2 GLSL 300 es Day/Night & warm-torch lighting helper (D-20 / D-34).
 * Reused identically by 3D `VOXEL_FRAGMENT_SHADER` and 2D `WORLD_MAP_TILE_FRAGMENT_SHADER`
 * so switching between 2D Overview and 3D Viewport stays 100% visually coupled with zero drift.
 *
 * Requires the host fragment shader to declare:
 *   uniform float uNightMix;
 *   uniform float uNightTemp;
 *   uniform float uDayLightMix;
 */
export const SHARED_DAY_NIGHT_LIGHTING_GLSL = `vec3 applySharedDayNightLighting(vec3 rgb, float bl, float sky) {
  if (uDayLightMix > 0.001) {
    float dayL = max(bl, sky);
    float dayShade = mix(1.0, 0.72 + 0.28 * dayL, uDayLightMix * (1.0 - uNightMix));
    rgb *= dayShade;
  }
  if (uNightMix > 0.001) {
    vec3 nightAmbient = mix(vec3(0.135, 0.155, 0.215), vec3(0.22, 0.30, 0.50), sky);
    vec3 coldGlow = vec3(0.76, 0.89, 1.00);
    vec3 normGlow = vec3(1.00, 0.78, 0.44);
    vec3 warmGlowCol = vec3(1.00, 0.60, 0.22);
    float nt = clamp(uNightTemp, -1.0, 1.0);
    vec3 glowTint = nt < 0.0 ? mix(normGlow, coldGlow, -nt) : mix(normGlow, warmGlowCol, nt);
    vec3 warmGlow = glowTint * pow(bl, 1.32) * 1.18;
    vec3 lit = rgb * clamp(nightAmbient + warmGlow, 0.11, 1.32);
    rgb = mix(rgb, lit, uNightMix);
  }
  return rgb;
}`;

export const VOXEL_FRAGMENT_SHADER = `#version 300 es
precision highp float;
in vec2 vUv;
in vec4 vCol;
in vec2 vLight;
in vec3 vWorldPos;
uniform sampler2D uAtlas;
uniform float uAlphaCutoff;
uniform float uNightMix;
uniform float uNightTemp; // -1 = cold white, 0 = normal MC torch, +1 = warm amber (default 0)
uniform float uDayLightMix; // 0 = flat daytime (Agent views), >0 = subtle cave depth shading in daytime WebUI
uniform vec2 uDiffDim; // x = desaturate [0..1], y = darken [0..1]; defaults (0,0) = pixel-identical no-op!
uniform vec3 uClipMin;
uniform vec3 uClipMax;
uniform int uFocusMode; // 0 = off, 1 = target core only (opaque), 2 = surrounding ghost only (translucent)
uniform vec3 uFocusMin;
uniform vec3 uFocusMax;
uniform float uFocusGhostAlpha;
out vec4 outColor;
${SHARED_DAY_NIGHT_LIGHTING_GLSL}
void main() {
  if (any(lessThan(vWorldPos, uClipMin)) || any(greaterThan(vWorldPos, uClipMax))) discard;
  if (uFocusMode == 1) {
    if (any(lessThan(vWorldPos, uFocusMin)) || any(greaterThan(vWorldPos, uFocusMax))) discard;
  } else if (uFocusMode == 2) {
    if (!any(lessThan(vWorldPos, uFocusMin)) && !any(greaterThan(vWorldPos, uFocusMax))) discard;
  }
  vec4 tex = texture(uAtlas, vUv);
  float a = tex.a * vCol.a;
  if (a < uAlphaCutoff) discard;
  vec3 rgb = tex.rgb * vCol.rgb;
  if (!gl_FrontFacing) rgb *= 0.80;
  float bl = vLight.x;
  float sky = vLight.y;
  rgb = applySharedDayNightLighting(rgb, bl, sky);
  if (uDiffDim.x > 0.001 || uDiffDim.y > 0.001) {
    float luma = dot(rgb, vec3(0.299, 0.587, 0.114));
    rgb = mix(rgb, vec3(luma), uDiffDim.x) * (1.0 - uDiffDim.y);
  }
  if (uFocusMode == 2) {
    float luma = dot(rgb, vec3(0.299, 0.587, 0.114));
    // Keep surrounding ghost silhouette legible even in dark Night mode (lift floor & cool blueprint tint!)
    vec3 dayGhost = mix(rgb, vec3(luma), 0.72) * 0.78;
    vec3 nightGhost = mix(vec3(max(luma * 2.2, 0.36)), vec3(0.46, 0.62, 0.86), 0.42);
    rgb = mix(dayGhost, nightGhost, uNightMix);
    a *= max(0.05, mix(uFocusGhostAlpha, max(uFocusGhostAlpha, 0.24), uNightMix));
  }
  outColor = vec4(rgb, a);
}`;

export const SKY_VERTEX_SHADER = `#version 300 es
precision highp float;
out vec2 vNdc;
void main() {
  vec2 p = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  vNdc = p;
  gl_Position = vec4(p, 0.9999, 1.0);
}`;

export const SKY_FRAGMENT_SHADER = `#version 300 es
precision highp float;
in vec2 vNdc;
uniform vec3 uZenithCol;
uniform vec3 uHorizonCol;
uniform vec3 uNadirCol;
uniform vec3 uCamFwd;
uniform vec3 uCamRight;
uniform vec3 uCamUp;
uniform float uTanHalfFov;
uniform float uAspect;
out vec4 outColor;
void main() {
  vec3 dir = normalize(uCamFwd + vNdc.x * uAspect * uTanHalfFov * uCamRight + vNdc.y * uTanHalfFov * uCamUp);
  float y = dir.y;
  vec3 col = y >= 0.0
    ? mix(uHorizonCol, uZenithCol, smoothstep(0.0, 0.58, y))
    : mix(uHorizonCol, uNadirCol, smoothstep(0.0, 0.42, -y));
  outColor = vec4(col, 1.0);
}`;

export const OVERLAY_LINE_VERTEX_SHADER = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;
layout(location=1) in vec4 aCol;
uniform mat4 uMvp;
uniform vec3 uOffset;
out vec4 vCol;
out vec3 vWorldPos;
void main() {
  vec3 wp = aPos + uOffset;
  vCol = aCol;
  vWorldPos = wp;
  gl_Position = uMvp * vec4(wp, 1.0);
}`;

export const OVERLAY_LINE_FRAGMENT_SHADER = `#version 300 es
precision highp float;
in vec4 vCol;
in vec3 vWorldPos;
uniform vec3 uClipMin;
uniform vec3 uClipMax;
out vec4 outColor;
void main() {
  if (any(lessThan(vWorldPos, uClipMin)) || any(greaterThan(vWorldPos, uClipMax))) discard;
  outColor = vCol;
}`;

export const DEFAULT_DAY_BG: readonly [number, number, number] = [0.11, 0.14, 0.20];
export const DEFAULT_LIGHT_STUDIO_BG: readonly [number, number, number] = [0.85, 0.89, 0.94];
export const DEFAULT_NIGHT_BG: readonly [number, number, number] = [0.03, 0.04, 0.08];
export const UNCLIPPED_MIN: readonly [number, number, number] = [-1e6, -1e6, -1e6];
export const UNCLIPPED_MAX: readonly [number, number, number] = [1e6, 1e6, 1e6];
