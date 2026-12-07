/**
 * Merges parallel casting passes back into one frame.
 *
 * The reference pipeline cast every figure from the *same* base image instead of
 * feeding each figure's result into the next pass. Chaining passes lets drift
 * compound — pass 2 repaints inside pass 1's already-repainted pixels, and the
 * depth ControlNet no longer matches the frame it is being applied to, which is
 * what melts faces at higher cast denoise. So the cast jobs here all take the
 * same base, and the pieces are reassembled in the front-end: base frame, then
 * each figure's own output where that figure's mask says it belongs.
 *
 * The seam is a feathered alpha rather than a hard cut. The Anima finish pass
 * usually hides a hard edge anyway, but a feather keeps the composite usable on
 * its own (and is what `routeB2_inpaint_casting.json` does with
 * MaskToImage → ImageBlur → ImageCompositeMasked, just without needing those
 * nodes in the graph).
 */

import type { RegionalPromptSelection } from "../types/index.js";

export interface CastCompositeLayer {
  /** PNG bytes of that figure's cast output (full frame). */
  imageBytes: number[];
  /** The region whose mask selects the figure inside the frame. */
  region: RegionalPromptSelection;
  /** Mask PNG bytes (white = use this layer). */
  maskBytes: number[];
}

/** Separable box blur on a single channel; feathering the mask seam. */
function boxBlurAlpha(alpha: Float32Array, width: number, height: number, radius: number): void {
  if (radius <= 0) return;
  const span = radius * 2 + 1;
  const tmp = new Float32Array(alpha.length);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let sum = 0;
    for (let x = -radius; x <= radius; x++) sum += alpha[row + Math.min(width - 1, Math.max(0, x))];
    for (let x = 0; x < width; x++) {
      tmp[row + x] = sum / span;
      const out = alpha[row + Math.max(0, x - radius)];
      const inn = alpha[row + Math.min(width - 1, x + radius + 1)];
      sum += inn - out;
    }
  }
  for (let x = 0; x < width; x++) {
    let sum = 0;
    for (let y = -radius; y <= radius; y++) sum += tmp[Math.min(height - 1, Math.max(0, y)) * width + x];
    for (let y = 0; y < height; y++) {
      alpha[y * width + x] = sum / span;
      const out = tmp[Math.max(0, y - radius) * width + x];
      const inn = tmp[Math.min(height - 1, y + radius + 1) * width + x];
      sum += inn - out;
    }
  }
}

function bytesToBlob(bytes: number[]): Blob {
  return new Blob([new Uint8Array(bytes)], { type: "image/png" });
}

async function decode(bytes: number[]): Promise<ImageBitmap> {
  return createImageBitmap(bytesToBlob(bytes));
}

/** Mask luminance (white = keep) as a 0..1 alpha grid, feathered at the edge. */
async function maskAlpha(maskBytes: number[], width: number, height: number, featherPx: number): Promise<Float32Array> {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  const alpha = new Float32Array(width * height);
  if (!ctx) return alpha;
  const bitmap = await decode(maskBytes);
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close?.();
  const data = ctx.getImageData(0, 0, width, height).data;
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    // Masks are written white-on-black, but tolerate an alpha-shaped mask too.
    const luma = (data[i] * 3 + data[i + 1] + data[i + 2]) / 5 / 255;
    alpha[p] = Math.max(luma, data[i + 3] / 255);
  }
  boxBlurAlpha(alpha, width, height, Math.round(featherPx));
  return alpha;
}

/**
 * Composite the cast layers over the base frame.
 *
 * `featherPx` is in image pixels; 0 gives the hard cut, and the default roughly
 * matches the 16-px blur radius used by the reference graphs at this resolution.
 */
export async function compositeCastResults(
  baseBytes: number[],
  layers: CastCompositeLayer[],
  featherPx = 6,
): Promise<{ bytes: number[]; width: number; height: number }> {
  const base = await decode(baseBytes);
  const width = base.width;
  const height = base.height;

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D is unavailable, cannot merge the casting passes");
  ctx.drawImage(base, 0, 0);

  const scratch = document.createElement("canvas");
  scratch.width = width;
  scratch.height = height;
  const sctx = scratch.getContext("2d");
  if (!sctx) throw new Error("Canvas 2D is unavailable, cannot merge the casting passes");

  for (const layer of layers) {
    const alpha = await maskAlpha(layer.maskBytes, width, height, featherPx);
    let touched = false;
    for (const v of alpha) {
      if (v > 0) {
        touched = true;
        break;
      }
    }
    if (!touched) continue;

    sctx.clearRect(0, 0, width, height);
    const bitmap = await decode(layer.imageBytes);
    sctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close?.();

    // Write the feathered mask into the scratch frame's alpha channel, then keep
    // only the layer pixels that survive it.
    const frame = sctx.getImageData(0, 0, width, height);
    for (let p = 0, i = 0; i < frame.data.length; i += 4, p++) {
      frame.data[i + 3] = Math.round(frame.data[i + 3] * alpha[p]);
    }
    sctx.putImageData(frame, 0, 0);
    ctx.drawImage(scratch, 0, 0);
  }

  base.close?.();
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("Failed to encode the merged casting frame");
  return { bytes: Array.from(new Uint8Array(await blob.arrayBuffer())), width, height };
}
