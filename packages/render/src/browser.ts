/**
 * 100% browser-safe entry point (`@renoblock/render/browser`).
 * Exports shared GLSL 300 es 3D/2D shaders, pure Amanatides-Woo DDA voxel raycasting,
 * the zero-copy `RBS3` 3D binary scene decoder, and the `RBTA` 2D top-atlas binary codec
 * with ZERO Node.js or Playwright imports.
 */
export * from "./shaders.js";
export * from "./world-map-shaders.js";
export * from "./dda-raycast.js";
export * from "./scene-binary.js";
export * from "./chunk-mesh-binary.js";
