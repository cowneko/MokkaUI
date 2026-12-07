/**
 * Drives one composition-cast run as a chain of ComfyUI jobs.
 *
 * The Rust backend emits one graph per `GenerationParams`, and a graph carries
 * one `model_architecture`, so the two model families of this pipeline (an
 * Illustrious-class base + cast, an Anima finish) have to be separate jobs —
 * exactly the shape `regionalInpaintChain.ts` already uses. Job order:
 *
 *   1 composition  txt2img   + depth ControlNet from the composition reference
 *   N casting      inpaint   one job per drawn region, mask from the region
 *   1 finish       img2img   Anima split weights, no ControlNet
 *
 * Each casting job uploads the previous job's output and its own mask to the
 * engine input dir, so the engine sees plain filenames, as the reference graphs
 * do. Only the final job is kept in the gallery unless the user asks for every
 * stage (`keepStageImages`), and facefix / detail segments / upscaling are
 * deferred to the finish job so they never re-noise an unfinished frame.
 */

import { getPresetModel, getPresetPreprocessor } from "../config/controlnet-presets.js";
import { models } from "../stores/models.svelte.js";
import { generation } from "../stores/generation.svelte.js";
import type {
  ControlNetPayload,
  GenerationParams,
  RegionalPromptSelection,
  CompositionCastSettings,
} from "../types/index.js";
import { uploadImageBytes } from "./api.js";
import { renderRegionMaskPngBytes } from "./regionalMask.js";
import { compositeCastResults, type CastCompositeLayer } from "./compositionCastComposite.js";
import { regionalChainStepSeed } from "./regionalChainSeed.js";
import {
  tempOutputToUploadBytes,
  waitForPromptCompletion,
  waitForPromptOutput,
} from "./waitForPrompt.js";
import {
  castFigurePrompt,
  castFinishPrompt,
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

  // Every casting pass starts from the SAME base frame. Chaining pass N+1 onto
  // pass N's output makes the drift compound — the depth ControlNet is applied to
  // a frame it no longer matches, which is what melts faces at cast denoise. The
  // reference graphs cast in parallel for the same reason; the pieces are merged
  // back together below.
  callbacks.onWaitingForOutput?.();
  await waitForPromptCompletion(base.promptId, 900_000);
  const baseOut = await waitForPromptOutput(base.promptId);
  if (!baseOut?.length) throw new Error(`Composition stage produced no output image (job ${base.promptId})`);
  const baseBytes = await tempOutputToUploadBytes(baseOut[0]);
  const baseUpload = await uploadImageBytes(baseBytes, `composition_cast_base_${Date.now()}.png`);
  const baseImage = baseUpload.name;
  const figureCount = regions.length;

  const castLayers: CastCompositeLayer[] = [];

  for (let i = 0; i < regions.length; i++) {
    if (cancelled()) return { stages, finalPromptId: null, cancelled: true };

    const region = regions[i];
    const maskBytes = await renderRegionMaskPngBytes(region, generation.width, generation.height);
    const maskUpload = await uploadImageBytes(
      maskBytes,
      `composition_cast_mask_${i}_${Date.now()}.png`,
    );

    const label = `Cast ${i + 1}/${regions.length}${characterNames[i] ? ` · ${characterNames[i]}` : ""}`;
    const params: GenerationParams = {
      ...baseParams,
      mode: "inpainting",
      input_image: baseImage,
      mask_image: maskUpload.name,
      grow_mask_by: settings.growMaskBy,
      denoise: settings.castDenoise,
      seed: regionalChainStepSeed(baseSeed, i + 1),
      // The figure's own tags sit at the end of the prompt: the tag block that
      // lands inside the mask wants the strongest attention slot.
      positive_prompt: castFigurePrompt(region, figureCount)
        ? `${baseParams.positive_prompt}, ${castFigurePrompt(region, figureCount)}`
        : baseParams.positive_prompt,
      controlnet: buildCastControlNet(settings, "cast"),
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
    castLayers.push({ imageBytes: await tempOutputToUploadBytes(castOut[0]), region, maskBytes });
  }

  if (cancelled()) return { stages, finalPromptId: null, cancelled: true };

  // Reassemble the parallel passes: base frame, then each figure where its own
  // mask says it belongs, with a feathered seam.
  const merged = await compositeCastResults(baseBytes, castLayers, settings.seamFeatherPx);
  const castImage = await uploadImageBytes(
    merged.bytes,
    `composition_cast_merged_${Date.now()}.png`,
  );
  const previousImage = baseImage;

  const finish = generation.toParams({ includeConditioningRegions: false, outsidePausedRun: true });
  finish.mode = "img2img";
  finish.input_image = castImage.name || previousImage || "";
  finish.mask_image = null;
  finish.denoise = settings.finishDenoise;
  finish.steps = settings.finishSteps;
  finish.cfg = settings.finishCfg;
  finish.sampler_name = settings.finishSampler;
  finish.scheduler = settings.finishScheduler;
  finish.batch_size = 1;
  finish.seed = regionalChainStepSeed(baseSeed, regions.length + 1);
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
  finish.positive_prompt = castFinishPrompt({
    qualityPositive: "",
    castNames: characterClauses.filter(Boolean).length ? characterClauses : characterNames,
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
