/**
 * Drives one composition-cast run as a chain of ComfyUI jobs.
 *
 * The structure is the one verified end-to-end by hand and documented in the
 * `comfyui-prompt-engineer` skill (`references/faithful_oneshot_nodes.md`).
 * The Rust backend emits one graph per `GenerationParams`, and a graph carries
 * one `model_architecture`, so the two model families of this pipeline (an
 * Illustrious-class base + cast, an Anima finish) have to be separate jobs —
 * exactly the shape `regionalInpaintChain.ts` already uses. Job order:
 *
 *   1 composition  txt2img   + depth ControlNet 0.8 (end 0.8) from the
 *                            composition reference. That image is used ONLY as
 *                            the depth source, never as pixels, so it cannot
 *                            leak the reference's identities.
 *   N passes       inpaint   one job per drawn region. `figure` regions cast a
 *                            character (ControlNet 0.55, denoise 0.85) and chain
 *                            onto the previous pass' frame; `retouch` regions fix
 *                            what a cast got wrong (weak ControlNet 0.4, denoise
 *                            0.8) and `erase` regions remove a stray object (no
 *                            ControlNet, dilated mask). The repairs are blended
 *                            back over the running frame, matching the verified
 *                            graph's ImageCompositeMasked nodes — this fork has
 *                            no such node, so the blend happens here.
 *   1 finish       img2img   Anima split weights, denoise 0.55, no ControlNet.
 *
 * Every mask is feathered (gaussian) before upload — the front-end equivalent of
 * the verified graph's MaskToImage → ImageBlur → ImageToMask block. That soft
 * edge is what lets a pass inpaint the previous pass' frame at denoise 0.85
 * without the seam turning into a scar; with hard masks, chaining melts faces,
 * which is why `chainCastPasses: false` exists as the alternative (every region
 * cast from the base frame, merged with a feathered seam).
 *
 * Each job uploads its input frame and mask to the engine input dir, so the
 * engine sees plain filenames, as the reference graphs do. Only the final job is
 * kept in the gallery unless the user asks for every stage (`keepStageImages`),
 * and facefix / detail segments / upscaling are deferred to the finish job so
 * they never re-noise an unfinished frame.
 */

import { getPresetModel, getPresetPreprocessor } from "../config/controlnet-presets.js";
import { models } from "../stores/models.svelte.js";
import { generation } from "../stores/generation.svelte.js";
import type {
  ControlNetPayload,
  GenerationParams,
  RegionalPromptSelection,
  CompositionCastSettings,
  CompositionCastPass,
} from "../types/index.js";
import { uploadImageBytes } from "./api.js";
import { renderRegionMaskPngBytes } from "./regionalMask.js";
import {
  compositeCastResults,
  featherMaskPngBytes,
  type CastCompositeLayer,
} from "./compositionCastComposite.js";
import { regionalChainStepSeed } from "./regionalChainSeed.js";
import {
  tempOutputToUploadBytes,
  waitForPromptCompletion,
  waitForPromptOutput,
} from "./waitForPrompt.js";
import {
  castFigurePrompt,
  castFinishPrompt,
  castPassBlendsBack,
  castPassControl,
  castPassDenoise,
  castPassGrow,
  castPassKind,
  castPassNegative,
  castPassUsesControlNet,
  castStyleAnchor,
  resolveFinishTrio,
  replaceQualityTags,
  type FinishModelTrio,
} from "./compositionCast.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export type CompositionCastPhase = "composition" | "cast" | "finish";

export interface CompositionCastStepContext {
  phase: CompositionCastPhase;
  /** 1-based index inside its phase. */
  index: number;
  /** Jobs in this run (1 + regions + 1). */
  total: number;
  /** Human label for the progress panel, e.g. "Cast 2/3 · MaoMao". */
  label: string;
  /** Whether this job's images should reach the gallery. */
  isFinalOutput: boolean;
}

export interface CompositionCastCallbacks {
  submit(params: GenerationParams, context: CompositionCastStepContext): Promise<{ promptId: string; seed: string }>;
  onWaitingForOutput?(): void;
  shouldCancel?(): boolean;
}

export interface CompositionCastResult {
  stages: Array<{ phase: CompositionCastPhase; index: number; label: string; promptId: string; seed: string }>;
  finalPromptId: string | null;
  cancelled: boolean;
}

export class CompositionCastError extends Error {
  constructor(
    message: string,
    /** i18n key when the caller can translate it, otherwise null. */
    public readonly messageKey: string | null = null,
  ) {
    super(message);
    this.name = "CompositionCastError";
  }
}

/** Resolve the depth ControlNet used by the base pass and re-applied per cast. */
function buildCastControlNet(
  settings: CompositionCastSettings,
  stage: "base" | "cast",
): ControlNetPayload {
  const family = generation.modelFamily;
  const presetModel = getPresetModel("depth", family);
  const model = generation.controlnetModel?.trim() || presetModel?.filename || "";
  if (!model) {
    throw new CompositionCastError(
      "No SDXL depth ControlNet is configured — pick one in the ControlNet panel.",
      "generation.regional.cast_missing_controlnet_model",
    );
  }
  const preprocessor = generation.controlnetPreprocessor?.trim() || getPresetPreprocessor("depth", family) || "";
  return {
    enabled: true,
    preset: "depth",
    controlnet_model: model,
    preprocessor,
    image: settings.referenceImage ?? "",
    strength: stage === "base" ? settings.baseControlStrength : settings.castControlStrength,
    start_percent: 0,
    end_percent: stage === "base" ? settings.baseControlEndPercent : settings.castControlEndPercent,
  };
}

/** Fields that must only run on the job whose output the user keeps. */
function deferPostProcessing(params: GenerationParams): void {
  params.facefix_enabled = false;
  params.detail_segments = [];
  params.upscale_enabled = false;
  params.save_pre_upscale_image = false;
  params.style_transfer_enabled = false;
}

/**
 * Run the whole cast. `regions` are the drawn figures in screen order, each with
 * its own tag block; `characterNames` label the progress line and
 * `characterClauses` (each bound card's prompt) tell the finish pass who to draw.
 */
export async function runCompositionCast(input: {
  settings: CompositionCastSettings;
  regions: RegionalPromptSelection[];
  characterNames: string[];
  characterClauses: string[];
  callbacks: CompositionCastCallbacks;
}): Promise<CompositionCastResult> {
  const { settings, regions, characterNames, characterClauses, callbacks } = input;
  const total = 1 + regions.length + 1;
  const stages: CompositionCastResult["stages"] = [];
  const cancelled = () => callbacks.shouldCancel?.() === true;

  const trio = resolveFinishTrio(
    {
      diffusionModels: models.diffusionModels,
      textEncoders: models.textEncoders,
      vaes: models.vaes,
    },
    {
      model: settings.finishModel,
      clip: settings.finishClip,
      clipType: settings.finishClipType,
      vae: settings.finishVae,
    },
  );
  if (!trio) {
    throw new CompositionCastError(
      "The finish pass needs an Anima diffusion model, text encoder and VAE — none are installed.",
      "generation.regional.cast_missing_finish_model",
    );
  }

  const baseParams = generation.toParams({ includeConditioningRegions: false, outsidePausedRun: true });
  if (baseParams.mode !== "txt2img") {
    baseParams.mode = "txt2img";
    baseParams.input_image = null;
    baseParams.mask_image = null;
  }
  deferPostProcessing(baseParams);
  baseParams.batch_size = 1;
  baseParams.controlnet = buildCastControlNet(settings, "base");

  const baseSeed = baseParams.seed;
  const keepStage = settings.keepStageImages;

  const base = await callbacks.submit(baseParams, {
    phase: "composition",
    index: 1,
    total,
    label: "Composition",
    isFinalOutput: keepStage,
  });
  stages.push({ phase: "composition", index: 1, label: "Composition", promptId: base.promptId, seed: base.seed });

  callbacks.onWaitingForOutput?.();
  await waitForPromptCompletion(base.promptId, 900_000);
  const baseOut = await waitForPromptOutput(base.promptId);
  if (!baseOut?.length) throw new Error(`Composition stage produced no output image (job ${base.promptId})`);
  const baseBytes = await tempOutputToUploadBytes(baseOut[0]);
  const baseUpload = await uploadImageBytes(baseBytes, `composition_cast_base_${Date.now()}.png`);
  const baseImage = baseUpload.name;

  // Verified pass order: every figure first, then the small repairs, then the
  // erasures. A repair only makes sense once its figure has been cast, and an
  // erasure last so a late figure cannot re-draw the object over the patch.
  const passOrder: CompositionCastPass[] = ["figure", "retouch", "erase"];
  const ordered = passOrder.flatMap((kind) => regions.filter((r) => castPassKind(r) === kind));
  // Labels and card clauses arrive aligned to `regions`, so every lookup by pass
  // index has to go back through the region it came from.
  const sourceIndex = ordered.map((r) => regions.indexOf(r));
  const figureIndexes = ordered
    .map((r, i) => (castPassKind(r) === "figure" ? i : -1))
    .filter((i) => i >= 0);
  const figureCount = figureIndexes.length || 1;

  // The running frame every later pass works on. Casting passes chain onto each
  // other (pass N+1 inpaints pass N's frame) as the verified graph does; the
  // soft mask edge is what keeps that compounding drift from showing.
  let frameImage = baseImage;
  let frameBytes = baseBytes;
  const castLayers: CastCompositeLayer[] = [];

  for (let i = 0; i < ordered.length; i++) {
    if (cancelled()) return { stages, finalPromptId: null, cancelled: true };

    const region = ordered[i];
    const kind = castPassKind(region);
    const hardMask = await renderRegionMaskPngBytes(region, generation.width, generation.height);
    const maskBytes = await featherMaskPngBytes(hardMask, generation.width, generation.height, settings.maskSoftnessPx);
    const maskUpload = await uploadImageBytes(maskBytes, `composition_cast_mask_${i}_${Date.now()}.png`);

    const parallelFigure = kind === "figure" && !settings.chainCastPasses;
    const inputImage = parallelFigure ? baseImage : frameImage;

    const control = castPassControl(settings, region);
    const who = characterNames[sourceIndex[i]] ?? "";
    const passWord = kind === "figure" ? "Cast" : kind === "retouch" ? "Retouch" : "Erase";
    const label = `${passWord} ${i + 1}/${ordered.length}${who ? ` · ${who}` : ""}`;
    // Every masked pass — cast, retouch or erase — is prompted on its own
    // content: card quality tags plus this box's tags, and for a figure/retouch
    // box the in-mask count tag (`1girl`). The scene prompt is NOT repeated
    // here. Measured against the accepted frame, repeating it (with the frame's
    // `3girls`) drags the other characters into the mask: MAD 7.8 -> 25.7.
    // The scene still reaches the model twice, in the composition pass and in
    // the finish pass, which is where it belongs.
    const regionTags =
      kind === "erase" ? region.text.trim() : castFigurePrompt(region, figureCount);
    const maskedPassPositive = (): string => {
      const quality = generation.autoQualityTags
        ? (generation.isAnima ? generation.animaPositiveQuality : generation.customIllustriousPositiveQuality)
        : "";
      const parts = [quality.trim(), regionTags];
      // A box that draws a subject inherits the scene's trailing style tag, so
      // the repair is rendered in the same style as the frame around it. An
      // erase box must NOT: the anchor asks for rendered detail, and the stage's
      // job is to remove something. Measured — anchoring erase passes pushed the
      // cleaned edge from MAD 22 to 48.
      if (kind !== "erase") {
        const anchor = castStyleAnchor(baseParams.positive_prompt);
        if (anchor) parts.push(anchor);
      }
      return parts.filter(Boolean).join(", ");
    };
    // A box with no tags of its own has nothing to say about its content, so it
    // falls back to the scene prompt rather than painting a bare `1girl`.
    const positivePrompt = region.text.trim() ? maskedPassPositive() : baseParams.positive_prompt;
    const params: GenerationParams = {
      ...baseParams,
      mode: "inpainting",
      input_image: inputImage,
      mask_image: maskUpload.name,
      grow_mask_by: castPassGrow(settings, region),
      denoise: castPassDenoise(settings, region),
      seed: regionalChainStepSeed(baseSeed, i + 1),
      positive_prompt: positivePrompt,
      // Repair passes answer "fix this" by adding a figure, not just by
      // rendering one badly, so they carry the anti-figure negative.
      negative_prompt: castPassNegative(region, baseParams.negative_prompt),
      // An erase pass gets no ControlNet: the reference depth map still contains
      // the object being removed, so guiding with it draws the object back.
      controlnet: castPassUsesControlNet(region)
        ? {
            ...buildCastControlNet(settings, "cast"),
            strength: control.strength,
            end_percent: control.endPercent,
          }
        : null,
    };
    deferPostProcessing(params);

    const submitted = await callbacks.submit(params, {
      phase: "cast",
      index: i + 1,
      total,
      label,
      isFinalOutput: keepStage,
    });
    stages.push({ phase: "cast", index: i + 1, label, promptId: submitted.promptId, seed: submitted.seed });

    callbacks.onWaitingForOutput?.();
    await waitForPromptCompletion(submitted.promptId, 900_000);
    const castOut = await waitForPromptOutput(submitted.promptId);
    if (!castOut?.length) throw new Error(`Casting pass ${i + 1} produced no output image`);
    const outBytes = await tempOutputToUploadBytes(castOut[0]);

    if (parallelFigure) {
      castLayers.push({ imageBytes: outBytes, region, maskBytes });
      continue;
    }
    if (castPassBlendsBack(region)) {
      // Repair and erase passes keep everything outside their mask: the frame is
      // reassembled here instead of in the graph (ImageCompositeMasked in the
      // verified graph), then uploaded as the frame for the next pass.
      const blended = await compositeCastResults(frameBytes, [{ imageBytes: outBytes, region, maskBytes }], 0);
      frameBytes = blended.bytes;
      frameImage = (await uploadImageBytes(blended.bytes, `composition_cast_frame_${i}_${Date.now()}.png`)).name;
      continue;
    }
    frameBytes = outBytes;
    frameImage = (await uploadImageBytes(outBytes, `composition_cast_frame_${i}_${Date.now()}.png`)).name;
  }

  if (cancelled()) return { stages, finalPromptId: null, cancelled: true };

  // Parallel mode: base frame, then each figure where its own mask says it
  // belongs, with a feathered seam.
  let castImage = frameImage;
  if (castLayers.length) {
    const merged = await compositeCastResults(baseBytes, castLayers, settings.seamFeatherPx);
    castImage = (await uploadImageBytes(merged.bytes, `composition_cast_merged_${Date.now()}.png`)).name;
  }

  const finish = generation.toParams({ includeConditioningRegions: false, outsidePausedRun: true });
  finish.mode = "img2img";
  finish.input_image = castImage;
  finish.mask_image = null;
  finish.denoise = settings.finishDenoise;
  finish.steps = settings.finishSteps;
  finish.cfg = settings.finishCfg;
  finish.sampler_name = settings.finishSampler;
  finish.scheduler = settings.finishScheduler;
  finish.batch_size = 1;
  finish.seed = regionalChainStepSeed(baseSeed, ordered.length + 1);
  finish.controlnet = null;
  finish.style_transfer_enabled = false;
  finish.grow_mask_by = 6;

  // The finish pass runs on a different family, so the base family's quality
  // tags are swapped for Anima's. Exact-string removal of what the base pass
  // was given, so nothing else in the user's prompt is touched.
  if (generation.autoQualityTags) {
    const from = generation.isAnima ? generation.animaPositiveQuality : generation.customIllustriousPositiveQuality;
    const fromNeg = generation.isAnima ? generation.animaNegativeQuality : generation.customIllustriousNegativeQuality;
    finish.positive_prompt = replaceQualityTags(baseParams.positive_prompt, from, generation.animaPositiveQuality);
    finish.negative_prompt = replaceQualityTags(baseParams.negative_prompt, fromNeg, generation.animaNegativeQuality);
  }
  // The finish pass names the cast characters. Retouch and erase regions are not
  // characters, so only the figure passes contribute names here.
  const figureCastNames = figureIndexes
    .map((i) => characterClauses[sourceIndex[i]] || characterNames[sourceIndex[i]])
    .filter((v): v is string => !!v);
  finish.positive_prompt = castFinishPrompt({
    qualityPositive: "",
    castNames: figureCastNames.length ? figureCastNames : characterClauses.filter(Boolean),
    sceneClause: finish.positive_prompt,
    figureCount,
  });

  // The finish pass runs a different family, so it carries its own weights.
  // Anima is split-only: a checkpoint in the payload would make the backend
  // reject the job, exactly as the standalone Anima mode does.
  finish.model_architecture = "anima";
  finish.use_split_model = true;
  finish.is_sdxl_like = false;
  finish.is_vpred_model = false;
  finish.vpred_rescale_cfg = false;
  finish.model_source_category = "diffusion_models";
  finish.diffusion_model = trio.diffusion_model;
  finish.clip_model = trio.clip_model;
  finish.clip_type = trio.clip_type;
  finish.vae = trio.vae;


  const finalStep = await callbacks.submit(finish, {
    phase: "finish",
    index: 1,
    total,
    label: "Finish · Anima",
    isFinalOutput: true,
  });
  stages.push({ phase: "finish", index: 1, label: "Finish · Anima", promptId: finalStep.promptId, seed: finalStep.seed });

  // Give the frontend a beat to settle before the caller resumes normal work.
  await sleep(250);

  return { stages, finalPromptId: finalStep.promptId, cancelled: false };
}
