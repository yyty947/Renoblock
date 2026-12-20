import { VoxelPresence, type CanonicalVoxelIR, type Size3, type Vec3 } from "@renoblock/contracts";
import { computeNaturalMasks, type NaturalVoxelMasks } from "@renoblock/core";

/**
 * Compact 1-bit packed occupancy bitmap in canonical YZX layout matching `voxelIndex()`.
 * At 100^3 (1M voxels), raw size is 125 KB (86x smaller than duplicating JS mesh arrays for CPU raycasting).
 */
export interface OccupancyBitmap {
  readonly size: Size3;
  readonly bits: Uint8Array;
  readonly occupiedCount: number;
  /** Optional 1-bit natural mask (terrain/leaves/tree trunks/flora) so DDA skips stripped natural voxels in manmade mode. */
  readonly naturalBits?: Uint8Array;
}

export interface PickHit {
  /** Base-anchored coordinate (may be negative when variant expanded -X/-Y/-Z). */
  readonly baseCoord: Vec3;
  /** Local IR coordinate in [0..size-1]. */
  readonly localCoord: Vec3;
  /** Unit cardinal normal of the hit voxel face. */
  readonly normal: Vec3;
  /** Ray parameter t in display world space. */
  readonly t: number;
}

export function isOccupancyBitSet(bits: Uint8Array, idx: number): boolean {
  return (((bits[idx >>> 3] ?? 0) >>> (idx & 7)) & 1) === 1;
}

/**
 * Builds a 1-bit packed occupancy bitmap for fast Amanatides-Woo 3D Voxel DDA picking (<0.05ms at 100^3).
 */
export function buildOccupancyBitmap(
  ir: CanonicalVoxelIR,
  opts?: { readonly includeNaturalMask?: boolean; readonly naturalMasks?: NaturalVoxelMasks },
): OccupancyBitmap {
  const { size, presence, palette, paletteIndices } = ir;
  const vol = size.x * size.y * size.z;
  const byteLen = (vol + 7) >>> 3;
  const bits = new Uint8Array(byteLen);

  const palIsAir = new Uint8Array(palette.length);
  for (let p = 0; p < palette.length; p++) {
    const id = palette[p]!.blockId;
    if (id === "minecraft:air" || id === "minecraft:cave_air" || id === "minecraft:void_air") {
      palIsAir[p] = 1;
    }
  }

  let occupiedCount = 0;
  for (let i = 0; i < vol; i++) {
    if (presence[i] !== VoxelPresence.BLOCK) continue;
    if (palIsAir[paletteIndices[i]!] === 1) continue;
    bits[i >>> 3] = bits[i >>> 3]! | (1 << (i & 7));
    occupiedCount++;
  }

  let naturalBits: Uint8Array | undefined;
  if (opts?.includeNaturalMask || opts?.naturalMasks) {
    const nat = opts.naturalMasks ?? computeNaturalMasks(ir);
    naturalBits = new Uint8Array(byteLen);
    for (let i = 0; i < vol; i++) {
      if (
        nat.isTerrainMask[i] === 1 ||
        nat.isNatLeafMask[i] === 1 ||
        nat.isNaturalTreeTrunk[i] === 1 ||
        nat.isFloraMask[i] === 1 ||
        nat.isSurfaceGroundTorch[i] === 1
      ) {
        naturalBits[i >>> 3] = naturalBits[i >>> 3]! | (1 << (i & 7));
      }
    }
  }

  return { size, bits, occupiedCount, ...(naturalBits ? { naturalBits } : {}) };
}

/**
 * Amanatides-Woo 3D Voxel DDA raycaster over a 1-bit occupancy bitmap.
 * Handles clip-box entry faces and negative `baseOffset` seamlessly in <= 0.05ms at 100^3.
 */
export function pickVoxelDDA(
  rayOriginWorld: Vec3,
  rayDirWorld: Vec3,
  slot: {
    readonly size: Size3;
    readonly baseOffset: Vec3;
    readonly meshOffset: Vec3;
    readonly occBits: Uint8Array;
  },
  clipWorld: { readonly min: Vec3; readonly max: Vec3 }, // half-open [min, max)
  skipFn?: (idx: number) => boolean,
): PickHit | null {
  const ox = rayOriginWorld.x - slot.meshOffset.x;
  const oy = rayOriginWorld.y - slot.meshOffset.y;
  const oz = rayOriginWorld.z - slot.meshOffset.z;
  const dx = rayDirWorld.x;
  const dy = rayDirWorld.y;
  const dz = rayDirWorld.z;

  const bMinX = Math.max(0, Math.floor(clipWorld.min.x - slot.meshOffset.x));
  const bMinY = Math.max(0, Math.floor(clipWorld.min.y - slot.meshOffset.y));
  const bMinZ = Math.max(0, Math.floor(clipWorld.min.z - slot.meshOffset.z));
  const bMaxX = Math.min(slot.size.x, Math.ceil(clipWorld.max.x - slot.meshOffset.x));
  const bMaxY = Math.min(slot.size.y, Math.ceil(clipWorld.max.y - slot.meshOffset.y));
  const bMaxZ = Math.min(slot.size.z, Math.ceil(clipWorld.max.z - slot.meshOffset.z));
  if (bMinX >= bMaxX || bMinY >= bMaxY || bMinZ >= bMaxZ) return null;

  let tEnter = -Infinity;
  let tExit = Infinity;
  let enterNx = 0, enterNy = 0, enterNz = 0;

  const slab = (o: number, d: number, mn: number, mx: number, axis: 0 | 1 | 2): boolean => {
    if (Math.abs(d) < 1e-8) return o >= mn && o <= mx;
    let t1 = (mn - o) / d;
    let t2 = (mx - o) / d;
    let nSign = -1;
    if (t1 > t2) {
      const tmp = t1; t1 = t2; t2 = tmp;
      nSign = 1;
    }
    if (t1 > tEnter) {
      tEnter = t1;
      enterNx = axis === 0 ? nSign : 0;
      enterNy = axis === 1 ? nSign : 0;
      enterNz = axis === 2 ? nSign : 0;
    }
    if (t2 < tExit) tExit = t2;
    return tEnter <= tExit;
  };

  if (!slab(ox, dx, bMinX, bMaxX, 0) || !slab(oy, dy, bMinY, bMaxY, 1) || !slab(oz, dz, bMinZ, bMaxZ, 2)) {
    return null;
  }
  if (tExit < 0) return null;

  const tStart = Math.max(0, tEnter);
  const eps = 1e-5;
  const sx = ox + dx * (tStart + eps);
  const sy = oy + dy * (tStart + eps);
  const sz = oz + dz * (tStart + eps);
  let ix = Math.max(bMinX, Math.min(bMaxX - 1, Math.floor(sx)));
  let iy = Math.max(bMinY, Math.min(bMaxY - 1, Math.floor(sy)));
  let iz = Math.max(bMinZ, Math.min(bMaxZ - 1, Math.floor(sz)));

  const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
  const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  const stepZ = dz > 0 ? 1 : dz < 0 ? -1 : 0;
  const tDeltaX = stepX !== 0 ? Math.abs(1 / dx) : Infinity;
  const tDeltaY = stepY !== 0 ? Math.abs(1 / dy) : Infinity;
  const tDeltaZ = stepZ !== 0 ? Math.abs(1 / dz) : Infinity;
  let tMaxX = stepX > 0 ? tStart + (ix + 1 - (ox + dx * tStart)) / dx : stepX < 0 ? tStart + (ix - (ox + dx * tStart)) / dx : Infinity;
  let tMaxY = stepY > 0 ? tStart + (iy + 1 - (oy + dy * tStart)) / dy : stepY < 0 ? tStart + (iy - (oy + dy * tStart)) / dy : Infinity;
  let tMaxZ = stepZ > 0 ? tStart + (iz + 1 - (oz + dz * tStart)) / dz : stepZ < 0 ? tStart + (iz - (oz + dz * tStart)) / dz : Infinity;

  let curT = tStart;
  let nx = enterNx, ny = enterNy, nz = enterNz;
  const layer = slot.size.x * slot.size.z;
  const maxSteps = (bMaxX - bMinX) + (bMaxY - bMinY) + (bMaxZ - bMinZ) + 2;

  for (let s = 0; s < maxSteps; s++) {
    const idx = iy * layer + iz * slot.size.x + ix;
    if ((((slot.occBits[idx >>> 3] ?? 0) >>> (idx & 7)) & 1) === 1 && (!skipFn || !skipFn(idx))) {
      return {
        baseCoord: { x: ix - slot.baseOffset.x, y: iy - slot.baseOffset.y, z: iz - slot.baseOffset.z },
        localCoord: { x: ix, y: iy, z: iz },
        normal: { x: nx, y: ny, z: nz },
        t: curT,
      };
    }
    if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
      curT = tMaxX; tMaxX += tDeltaX; ix += stepX; nx = -stepX; ny = 0; nz = 0;
      if (ix < bMinX || ix >= bMaxX) break;
    } else if (tMaxY <= tMaxZ) {
      curT = tMaxY; tMaxY += tDeltaY; iy += stepY; nx = 0; ny = -stepY; nz = 0;
      if (iy < bMinY || iy >= bMaxY) break;
    } else {
      curT = tMaxZ; tMaxZ += tDeltaZ; iz += stepZ; nx = 0; ny = 0; nz = -stepZ;
      if (iz < bMinZ || iz >= bMaxZ) break;
    }
  }
  return null;
}
