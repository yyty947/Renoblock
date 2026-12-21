import { VoxelPresence, type CanonicalVoxelIR } from "@renoblock/contracts";
import { computeNaturalMasks, type NaturalVoxelMasks } from "@renoblock/core";
import { isOccupancyBitSet, pickVoxelDDA, type OccupancyBitmap, type PickHit } from "./dda-raycast.js";

export { isOccupancyBitSet, pickVoxelDDA, type OccupancyBitmap, type PickHit };

const FLUID_IDS = new Set(["minecraft:water", "minecraft:lava", "minecraft:bubble_column"]);

/**
 * Builds a 1-bit packed occupancy bitmap for fast Amanatides-Woo 3D Voxel DDA picking (<0.05ms at 100^3).
 * Honors `hideFluids` so underwater picking passes cleanly through hidden ocean water.
 */
export function buildOccupancyBitmap(
  ir: CanonicalVoxelIR,
  opts?: { readonly includeNaturalMask?: boolean; readonly naturalMasks?: NaturalVoxelMasks; readonly hideFluids?: boolean },
): OccupancyBitmap {
  const { size, presence, palette, paletteIndices } = ir;
  const vol = size.x * size.y * size.z;
  const byteLen = (vol + 7) >>> 3;
  const bits = new Uint8Array(byteLen);
  const hideFluids = Boolean(opts?.hideFluids);

  const palSkip = new Uint8Array(palette.length);
  for (let p = 0; p < palette.length; p++) {
    const id = palette[p]!.blockId;
    if (
      id === "minecraft:air" ||
      id === "minecraft:cave_air" ||
      id === "minecraft:void_air" ||
      (hideFluids && FLUID_IDS.has(id))
    ) {
      palSkip[p] = 1;
    }
  }

  let occupiedCount = 0;
  for (let i = 0; i < vol; i++) {
    if (presence[i] !== VoxelPresence.BLOCK) continue;
    if (palSkip[paletteIndices[i]!] === 1) continue;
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
