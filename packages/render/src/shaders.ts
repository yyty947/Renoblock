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

export const VOXEL_FRAGMENT_SHADER = `#version 300 es
precision highp float;
in vec2 vUv;
in vec4 vCol;
in vec2 vLight;
in vec3 vWorldPos;
uniform sampler2D uAtlas;
uniform float uAlphaCutoff;
uniform float uNightMix;
uniform vec2 uDiffDim; // x = desaturate [0..1], y = darken [0..1]; defaults (0,0) = pixel-identical no-op!
uniform vec3 uClipMin;
uniform vec3 uClipMax;
out vec4 outColor;
void main() {
  if (any(lessThan(vWorldPos, uClipMin)) || any(greaterThan(vWorldPos, uClipMax))) discard;
  vec4 tex = texture(uAtlas, vUv);
  float a = tex.a * vCol.a;
  if (a < uAlphaCutoff) discard;
  vec3 rgb = tex.rgb * vCol.rgb;
  if (!gl_FrontFacing) rgb *= 0.80;
  if (uNightMix > 0.001) {
    float bl = vLight.x;
    float sky = vLight.y;
    vec3 nightAmbient = mix(vec3(0.055, 0.065, 0.10), vec3(0.18, 0.25, 0.44), sky);
    vec3 warmGlow = vec3(1.00, 0.72, 0.36) * pow(bl, 1.35) * 1.18;
    vec3 lit = rgb * clamp(nightAmbient + warmGlow, 0.04, 1.25);
    rgb = mix(rgb, lit, uNightMix);
  }
  if (uDiffDim.x > 0.001 || uDiffDim.y > 0.001) {
    float luma = dot(rgb, vec3(0.299, 0.587, 0.114));
    rgb = mix(rgb, vec3(luma), uDiffDim.x) * (1.0 - uDiffDim.y);
  }
  outColor = vec4(rgb, a);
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
