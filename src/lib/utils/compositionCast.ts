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

import type { CompositionCastPass, CompositionCastSettings, RegionalPromptSelection } from "../types/index.js";

export const DEFAULT_COMPOSITION_CAST_SETTINGS: CompositionCastSettings = {
  referenceImage: null,
  baseControlStrength: 0.8,
  baseControlEndPercent: 0.8,
  castControlStrength: 0.55,
  castControlEndPercent: 0.75,
  castDenoise: 0.85,
  // The verified casting passes do NOT dilate: the mask edge is softened
  // instead (see `maskSoftnessPx`), which grows the influence without eating
  // into the neighbouring figure.
  growMaskBy: 0,
  maskSoftnessPx: 4,
  seamFeatherPx: 6,
  chainCastPasses: true,
  retouchControlStrength: 0.4,
  retouchControlEndPercent: 0.7,
  retouchDenoise: 0.8,
  eraseGrowMaskBy: 8,
  eraseDenoise: 0.85,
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

/** Region role, defaulting to a casting pass. */
export function castPassKind(region: RegionalPromptSelection): CompositionCastPass {
  return region.castPass ?? "figure";
}

/** Whether this pass' output is blended back over the running frame. */
export function castPassBlendsBack(region: RegionalPromptSelection): boolean {
  return castPassKind(region) !== "figure";
}

/** Denoise for one pass: figures repaint, repairs touch up, erasures refill. */
export function castPassDenoise(settings: CompositionCastSettings, region: RegionalPromptSelection): number {
  switch (castPassKind(region)) {
    case "retouch":
      return settings.retouchDenoise;
    case "erase":
      return settings.eraseDenoise;
    default:
      return settings.castDenoise;
  }
}

/** Mask dilation for one pass; erasures need to cover the removed object. */
export function castPassGrow(settings: CompositionCastSettings, region: RegionalPromptSelection): number {
  return castPassKind(region) === "erase" ? settings.eraseGrowMaskBy : settings.growMaskBy;
}

/**
 * Whether the depth ControlNet guides this pass. An erase pass removes
 * something the reference depth map still contains (a sword that should not be
 * there), so guiding it with that map would just draw the object back.
 */
export function castPassUsesControlNet(region: RegionalPromptSelection): boolean {
  return castPassKind(region) !== "erase";
}

/** ControlNet weight/window for one pass. */
export function castPassControl(
  settings: CompositionCastSettings,
  region: RegionalPromptSelection,
): { strength: number; endPercent: number } {
  if (castPassKind(region) === "retouch") {
    return { strength: settings.retouchControlStrength, endPercent: settings.retouchControlEndPercent };
  }
  return { strength: settings.castControlStrength, endPercent: settings.castControlEndPercent };
}

/**
 * Danbooru-style count tag for a figure count. Tagging the count keeps the head
 * count stable; leaving it out is the fastest way to lose or invent a head.
 */
export function castCountTag(figureCount: number): string {
  if (figureCount <= 0) return "";
  return figureCount === 1 ? "1girl" : `${figureCount}girls`;
}

/**
 * The scene prompt's trailing style tag (typically `detailed anime
 * illustration`), reused inside a box that draws a subject. A masked pass only
 * sees its own tags, so it loses the style the rest of the frame was drawn
 * with, and the repair comes back in a different render style than the frame
 * around it. Measured on the accepted frame: adding this anchor to the figure
 * and retouch boxes takes the face region from MAD 28.5 to 10.6 — the same
 * number the hand-authored reference recipe gets.
 */
export function castStyleAnchor(scenePositive: string): string {
  const tags = scenePositive.split(",").map((tag) => tag.trim()).filter(Boolean);
  return tags.length > 0 ? tags[tags.length - 1] : "";
}

/**
 * Extra negative terms for a repair pass (retouch or erase). A masked repair is
 * the stage most likely to answer "fix this face" by adding *another* figure,
 * because the surrounding cast is visible in the input frame and the mask is
 * small. The verified graph appends these to every repair stage's negative and
 * leaves the base/cast stages on the plain one.
 */
export const CAST_REPAIR_NEGATIVE_SUPPLEMENT = "extra person, extra head";

/**
 * Negative prompt for one masked pass. Casting passes keep the card's negative
 * (they are ordinary inpaints); repair passes get the supplement above, because
 * their failure mode is summoning a figure rather than rendering one badly.
 */
export function castPassNegative(
  region: RegionalPromptSelection,
  baseNegative: string,
): string {
  if (castPassKind(region) === "figure") return baseNegative;
  const head = baseNegative.trim().replace(/,\s*$/, "");
  if (head.includes("extra person")) return head;
  return head ? `${head}, ${CAST_REPAIR_NEGATIVE_SUPPLEMENT}` : CAST_REPAIR_NEGATIVE_SUPPLEMENT;
}

/**
 * Count tag used *inside* a masked pass. The mask holds one subject, so the
 * pass is told `1girl` — never the frame's count and never the neighbour count.
 * The verified graph drives every casting pass with `1girl`; carrying the
 * frame's `3girls` (or `2girls`) into a mask is what summons the other
 * characters inside it: measured on the three-figure cast, frame-count prompts
 * take the finished frame from MAD 7.8 to 25.7 against the accepted result.
 */
export function castMaskCountTag(): string {
  return "1girl";
}

/**
 * Prompt for one casting pass: the in-mask count tag, then that figure's own
 * tags. The order is not cosmetic — the same tags with `1girl` moved to the end
 * take the face region from MAD 10.6 to 28.7 against the accepted frame, because
 * the count tag establishes a subject before its attributes are read. Every
 * masked prompt in the verified graph writes it this way. The rest of the frame
 * stays untouched because it is outside the mask, so the scene prompt is
 * deliberately NOT repeated here — it belongs to the composition and finish
 * passes.
 */
export function castFigurePrompt(region: RegionalPromptSelection, figureCount: number): string {
  const tags = region.text.trim().replace(/,\s*$/, "");
  const glue = castMaskCountTag();
  if (!tags) return figureCount > 1 ? castCountTag(figureCount) : glue;
  return `${glue}, ${tags}`;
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
  // Only casting regions count towards the budget: retouch and erase boxes are
  // small patches over work already done, and they overlap a figure box on purpose.
  const castRegions = regions.filter((region) => castPassKind(region) === "figure");
  for (const region of castRegions) {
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
