/**
 * Composition cast — the two-step pipeline that survives multi-figure scenes.
 *
 * Verified recipe (2026-12-07, RTX 4060 Ti, 1216x832, 16/16 keeps on the
 * composition and 0/16 anatomy slop on the cast; see the
 * `comfyui-prompt-engineer` skill, `references/reference-image-workflows.md`,
 * and the reference graphs `routeB2_inpaint_casting.json` /
 * `routeC_anima_finish.json` in ComfyUI's `user/default/workflows/`):
 *
 *   1a composition   txt2img on an Illustrious-class checkpoint with a depth
 *                    ControlNet taken from a reference *illustration*
 *                    (Xinsir, strength 0.8, guidance 0 -> 0.8). A flat scene
 *                    prompt only — no per-figure traits in this pass.
 *   1b casting       one inpaint job per figure. Binary latent mask
 *                    (LoadImageMask -> GrowMask 6 -> SetLatentNoiseMask),
 *                    denoise 0.85, and the same depth ControlNet re-applied
 *                    inside the mask at strength 0.55, 0 -> 0.75. Below 0.85
 *                    denoise the model invents hands; above it the count drifts.
 *   2  finish        img2img over the whole frame on Anima (split weights),
 *                    denoise 0.55, steps 30, CFG 4.5, er_sde + simple, no
 *                    ControlNet. This re-styles the cast and hides mask seams.
 *
 * Each stage is its own ComfyUI job: the graph is emitted by the Rust backend
 * from one `model_architecture` per job, so a single graph cannot cross model
 * families. `compositionCastChain.ts` drives the jobs; this module holds the
 * pure parts so they can be unit-tested without a GPU.
 */

import type { CompositionCastSettings, RegionalPromptSelection } from "../types/index.js";

export const DEFAULT_COMPOSITION_CAST_SETTINGS: CompositionCastSettings = {
  referenceImage: null,
  baseControlStrength: 0.8,
  baseControlEndPercent: 0.8,
  castControlStrength: 0.55,
  castControlEndPercent: 0.75,
  castDenoise: 0.85,
  growMaskBy: 6,
  seamFeatherPx: 6,
  finishDenoise: 0.55,
  finishSteps: 30,
  finishCfg: 4.5,
  finishSampler: "er_sde",
  finishScheduler: "simple",
  finishModel: null,
  finishClip: null,
  finishClipType: "stable_diffusion",
  finishVae: null,
  keepStageImages: false,
};

/**
 * Danbooru-style count tag for a figure count. Tagging the count keeps the head
 * count stable; leaving it out is the fastest way to lose or invent a head.
 */
export function castCountTag(figureCount: number): string {
  if (figureCount <= 0) return "";
  return figureCount === 1 ? "1girl" : `${figureCount}girls`;
}

/**
 * Count tag used *inside* a casting pass: the frame holds `figureCount` figures
 * but only one of them is being painted, so the pass is told about the others
 * (3 figures -> `2girls`). Verified on the three-figure cast.
 */
export function castNeighbourCountTag(figureCount: number): string {
  return castCountTag(Math.max(1, figureCount - 1));
}

/**
 * Prompt for one casting pass: that figure's own tags plus the neighbour count
 * tag. The rest of the frame stays untouched because it is outside the mask.
 */
export function castFigurePrompt(region: RegionalPromptSelection, figureCount: number): string {
  const tags = region.text.trim().replace(/,\s*$/, "");
  const glue = castNeighbourCountTag(figureCount);
  if (!tags) return glue;
  if (!glue) return tags;
  return `${tags}, ${glue}`;
}

/**
 * Prompt for the finish pass. The verified pass carries quality tags, then the
 * cast names (the short identity clause of each bound card), then the scene
 * clause, then the frame's count tag — Anima is a T5/Qwen-class encoder, so
 * adjacency in one clause is what binds a name to a figure.
 *
 * The reference run ended with a literal `1girl`; a figure-count tag is used
 * here instead so a three-figure cast is still told it is a three-figure frame.
 */
export function castFinishPrompt(options: {
  qualityPositive: string;
  castNames: string[];
  sceneClause: string;
  figureCount: number;
}): string {
  const parts = [
    options.qualityPositive.trim(),
    options.castNames.map((n) => n.trim()).filter(Boolean).join(", "),
    options.sceneClause.trim(),
    castCountTag(options.figureCount),
  ].filter(Boolean);
  return parts.join(", ");
}

/**
 * Strip a model family's quality tags out of a prompt so another family's tags
 * can replace them. Exact-string removal: the fragments come from the same
 * store fields that added them in the first place.
 */
export function replaceQualityTags(prompt: string, from: string, to: string): string {
  let out = prompt;
  const needle = from.trim();
  if (needle) {
    let idx: number;
    while ((idx = out.indexOf(needle)) !== -1) {
      out = (out.slice(0, idx) + out.slice(idx + needle.length))
        .replace(/^[\s,]+/, "")
        .replace(/[\s,]{2,}/g, ", ")
        .trim();
    }
  }
  const replacement = to.trim();
  if (!replacement) return out;
  return out ? `${replacement}, ${out}` : replacement;
}

export interface FinishModelTrio {
  diffusion_model: string;
  clip_model: string;
  clip_type: string;
  vae: string;
}

/**
 * Resolve the Anima split trio from what is actually installed. The finish pass
 * needs a diffusion model, a text encoder and a VAE; a checkpoint cannot stand
 * in (Anima weights are split-only).
 */
export function resolveFinishTrio(
  models: { diffusionModels: string[]; textEncoders: string[]; vaes: string[] },
  overrides: { model?: string | null; clip?: string | null; clipType?: string; vae?: string | null } = {},
): FinishModelTrio | null {
  const pick = (list: string[], prefer: RegExp, fallback: RegExp) =>
    list.find((m) => prefer.test(m)) ?? list.find((m) => fallback.test(m)) ?? null;

  const diffusion =
    overrides.model ??
    pick(models.diffusionModels, /anima.*aesthetic/i, /anima/i);
  if (!diffusion) return null;

  const clip =
    overrides.clip ??
    pick(models.textEncoders, /qwen_3_06b_base/i, /qwen.*0\.?6b/i) ??
    pick(models.textEncoders, /qwen/i, /t5/i);
  const vae =
    overrides.vae ??
    pick(models.vaes, /qwen_image_vae/i, /qwen/i) ??
    pick(models.vaes, /anime.*vae|ft-anime/i, /vae/i);
  if (!clip || !vae) return null;

  return {
    diffusion_model: diffusion,
    clip_model: clip,
    clip_type: overrides.clipType ?? "stable_diffusion",
    vae,
  };
}

/**
 * What a cast run needs that the UI may not have provided yet. Returned as i18n
 * keys so the caller can raise them as toasts before spending GPU time.
 */
export function castRunProblems(input: {
  referenceImage: string | null;
  regions: RegionalPromptSelection[];
  trio: FinishModelTrio | null;
}): string[] {
  const problems: string[] = [];
  if (!input.referenceImage) problems.push("generation.regional.cast_missing_reference");
  if (input.regions.length === 0) problems.push("generation.regional.cast_missing_regions");
  // A region with no tag block would inpaint the figure blind.
  if (input.regions.some((r) => !r.text.trim())) problems.push("generation.regional.cast_missing_regions");
  if (!input.trio) problems.push("generation.regional.cast_missing_finish_model");
  return problems;
}

/**
 * Mask-union coverage of the drawn regions, as a percentage of the frame. The
 * cast replaces what is inside the union, so a union near 100 % means the
 * regions were auto-filled as whole-frame rectangles and every figure gets
 * repainted by every pass (the original slop bug).
 */
export function castMaskUnionPercent(regions: RegionalPromptSelection[]): number {
  const cell = 100;
  const grid = new Uint8Array(cell * cell);
  const clamp = (v: number) => Math.max(0, Math.min(1, v));
  for (const region of regions) {
    if (region.shape === "lasso" && region.points && region.points.length >= 3) {
      const xs = region.points.map((p) => clamp(p.x));
      const ys = region.points.map((p) => clamp(p.y));
      const x0 = Math.floor(Math.min(...xs) * cell);
      const x1 = Math.ceil(Math.max(...xs) * cell);
      const y0 = Math.floor(Math.min(...ys) * cell);
      const y1 = Math.ceil(Math.max(...ys) * cell);
      for (let gy = y0; gy < y1; gy++) {
        for (let gx = x0; gx < x1; gx++) {
          const px = (gx + 0.5) / cell;
          const py = (gy + 0.5) / cell;
          if (pointInPolygon(px, py, region.points)) grid[gy * cell + gx] = 1;
        }
      }
      continue;
    }
    const x0 = Math.floor(clamp(region.x) * cell);
    const x1 = Math.ceil(clamp(region.x + region.width) * cell);
    const y0 = Math.floor(clamp(region.y) * cell);
    const y1 = Math.ceil(clamp(region.y + region.height) * cell);
    for (let gy = y0; gy < y1; gy++) {
      for (let gx = x0; gx < x1; gx++) grid[gy * cell + gx] = 1;
    }
  }
  let filled = 0;
  for (const v of grid) filled += v;
  return (filled / (cell * cell)) * 100;
}

function pointInPolygon(x: number, y: number, points: { x: number; y: number }[]): boolean {
  let inside = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const xi = points[i].x;
    const yi = points[i].y;
    const xj = points[j].x;
    const yj = points[j].y;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
