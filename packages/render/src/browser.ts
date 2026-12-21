/**
 * 100% browser-safe entry point (`@renoblock/render/browser`).
 * Exports shared GLSL 300 es shaders, pure Amanatides-Woo DDA voxel raycasting,
 * and the zero-copy `RBS3` binary scene decoder with ZERO Node.js or Playwright imports.
 */
export * from "./shaders.js";
export * from "./dda-raycast.js";
export * from "./scene-binary.js";
