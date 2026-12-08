//! Graph parity for the composition-cast generation mode.
//!
//! The cast was first proven by hand in the ComfyUI editor; the reference
//! graphs live in
//! `~/.local/share/com.mokkaui.desktop/comfyui/user/default/workflows/`:
//!   `routeB_depth_regional_composition.json`  composition base, depth CN @ 0.8
//!   `routeB2_inpaint_casting.json`            one inpaint pass per figure
//!   `routeC_anima_finish.json`                the Anima re-style at denoise 0.55
//! Those graphs are the spec. A stage that loses one of their nodes stops being
//! the pipeline that was actually verified, so this test pins the node classes
//! and the sampler settings the frontend's payloads have to produce. The
//! prompts and weights below are copied from the reference graphs so the emitted
//! graphs can be diffed against them line by line.
//!
//! `cargo test --test composition_cast_parity -- --nocapture` prints each
//! stage's node list. Set `COMPOSITION_CAST_DUMP_DIR` to also write the three
//! API-format graphs there for a live run against the engine.

use mokkaui_desktop_lib::comfyui::types::{ControlNetParam, GenerationParams};
use mokkaui_desktop_lib::templates::build_workflow;
use serde_json::Value;
use std::collections::BTreeMap;

const CHECKPOINT: &str = "ILLUSTRIOUS_oneObsession_v24.safetensors";
const REFERENCE: &str = "comp_ref.png";
const DEPTH_CN: &str = "xinsir-depth-sdxl.safetensors";

/// Composition prompt of the verified composition base (routeB, node 2).
const COMPOSITION_POSITIVE: &str = "masterpiece, best quality, amazing quality, highres,\n\
    3girls, multiple girls, lying, on back, on grass, from above, overhead shot, heads together,\n\
    meadow, flower, white flower, summer, sunlight, detailed anime illustration";

/// Negative prompt of the verified Illustrious stage (routeB, node 6).
const ILLUSTROUS_NEGATIVE: &str = "worst quality, bad quality, worst detail, jpeg artifacts, \
    signature, watermark, artist name, blurry, chromatic aberration, lens flare, overexposure, bloom";

/// Casting prompt of one figure (routeB2, node 55 = Maomao).
const CAST_POSITIVE: &str = "masterpiece, best quality, amazing quality, 1girl, \
    maomao (kusuriya no hitorigoto), kusuriya no hitorigoto, dark green hair, long hair, \
    blunt bangs, freckles, chinese clothes, hanfu";

/// Finish prompts of the verified Anima stage (routeC, nodes 7 and 8).
const FINISH_POSITIVE: &str = "masterpiece, best quality, score_7, safe, highres, 3girls, \
    multiple girls, souryuu asuka langley, neon genesis evangelion, orange hair, red plugsuit";
const FINISH_NEGATIVE: &str = "worst quality, low quality, score_1, score_2, score_3, \
    artist name, blurry, jpeg artifacts, chromatic aberration";

fn depth_control_net(strength: f64, end_percent: f64) -> ControlNetParam {
    ControlNetParam {
        enabled: true,
        preset: Some("depth".to_string()),
        controlnet_model: Some(DEPTH_CN.to_string()),
        image: Some(REFERENCE.to_string()),
        preprocessor: Some("DepthAnythingV2Preprocessor".to_string()),
        strength,
        start_percent: 0.0,
        end_percent,
    }
}

/// Stage 1: txt2img on the SDXL-class checkpoint with the depth ControlNet
/// holding the reference composition (0.8 strength, guide off after 80 %).
fn composition_params() -> GenerationParams {
    GenerationParams {
        mode: "txt2img".to_string(),
        positive_prompt: COMPOSITION_POSITIVE.to_string(),
        negative_prompt: ILLUSTROUS_NEGATIVE.to_string(),
        checkpoint: CHECKPOINT.to_string(),
        sampler_name: "euler_ancestral".to_string(),
        scheduler: "normal".to_string(),
        steps: 30,
        cfg: 5.5,
        width: 1216,
        height: 832,
        batch_size: 1,
        denoise: 1.0,
        model_architecture: "illustrious".to_string(),
        controlnet: Some(depth_control_net(0.8, 0.8)),
        ..Default::default()
    }
}

/// Stage 2: one casting pass. The previous stage's output is inpaint-rejected
/// outside one figure's mask while the same depth guide keeps the figure
/// anchored. 0.85 is the verified anatomy cliff.
fn cast_params() -> GenerationParams {
    GenerationParams {
        mode: "inpainting".to_string(),
        positive_prompt: CAST_POSITIVE.to_string(),
        negative_prompt: ILLUSTROUS_NEGATIVE.to_string(),
        checkpoint: CHECKPOINT.to_string(),
        input_image: Some("composition_cast_input_0.png".to_string()),
        mask_image: Some("composition_cast_mask_0.png".to_string()),
        // The verified casting passes do NOT dilate. The mask edge is feathered
        // in the mask PNG itself (the graph's MaskToImage → ImageBlur →
        // ImageToMask block), which softens the seam without eating into the
        // neighbouring figure the way GrowMask does.
        grow_mask_by: Some(0),
        sampler_name: "euler".to_string(),
        scheduler: "normal".to_string(),
        steps: 26,
        cfg: 5.5,
        width: 1216,
        height: 832,
        batch_size: 1,
        denoise: 0.85,
        model_architecture: "illustrious".to_string(),
        controlnet: Some(depth_control_net(0.55, 0.75)),
        ..Default::default()
    }
}

/// Stage 2b: a repair pass over a face, hands or a sleeve. Same shape as a
/// casting pass but lower denoise and a much weaker depth guide — the frame is
/// already correct, only the anatomy inside the mask has to be rebuilt.
fn retouch_params() -> GenerationParams {
    GenerationParams {
        denoise: 0.8,
        controlnet: Some(depth_control_net(0.4, 0.7)),
        ..cast_params()
    }
}

/// Stage 2c: removing a stray object. The mask is dilated so the object's edges
/// are covered, and there is no depth guide: the reference depth map still
/// contains the object, so applying it would simply draw the object back.
fn erase_params() -> GenerationParams {
    GenerationParams {
        grow_mask_by: Some(8),
        controlnet: None,
        ..cast_params()
    }
}

/// Stage 3: the Anima re-style. Split loaders, whole-frame img2img, no
/// ControlNet — the composition is already committed at this point.
fn finish_params() -> GenerationParams {
    GenerationParams {
        mode: "img2img".to_string(),
        positive_prompt: FINISH_POSITIVE.to_string(),
        negative_prompt: FINISH_NEGATIVE.to_string(),
        input_image: Some("composition_cast_finish_input.png".to_string()),
        sampler_name: "er_sde".to_string(),
        scheduler: "simple".to_string(),
        steps: 30,
        cfg: 4.5,
        width: 1216,
        height: 832,
        batch_size: 1,
        denoise: 0.55,
        model_architecture: "anima".to_string(),
        use_split_model: true,
        diffusion_model: Some("anima-aesthetic-v1.1.safetensors".to_string()),
        clip_model: Some("qwen_3_06b_base.safetensors".to_string()),
        clip_type: Some("stable_diffusion".to_string()),
        vae: Some("qwen_image_vae.safetensors".to_string()),
        ..Default::default()
    }
}

fn class_counts(workflow: &Value) -> BTreeMap<String, usize> {
    let mut counts = BTreeMap::new();
    if let Some(map) = workflow.as_object() {
        for node in map.values() {
            if let Some(class) = node.get("class_type").and_then(|c| c.as_str()) {
                *counts.entry(class.to_string()).or_insert(0) += 1;
            }
        }
    }
    counts
}

fn dump(label: &str, workflow: &Value) {
    let counts = class_counts(workflow);
    println!("--- {label}: {} nodes", counts.values().sum::<usize>());
    for (class, n) in &counts {
        println!("    {class} x{n}");
    }
}

fn find_class<'a>(workflow: &'a Value, class: &str) -> Option<(&'a str, &'a Value)> {
    workflow
        .as_object()
        .iter()
        .flat_map(|m| m.iter())
        .find(|(_, node)| node.get("class_type").and_then(|c| c.as_str()) == Some(class))
        .map(|(id, node)| (id.as_str(), node))
}

#[test]
fn composition_stage_locks_the_reference_with_a_depth_control_net() {
    let workflow = build_workflow(&composition_params(), 20261207, false);
    dump("composition", &workflow);

    for class in [
        "CheckpointLoaderSimple",
        "DepthAnythingV2Preprocessor",
        "ControlNetLoader",
        "ControlNetApplyAdvanced",
        "EmptyLatentImage",
        "KSampler",
        "MooshieSaveImage",
    ] {
        assert!(
            class_counts(&workflow).contains_key(class),
            "composition stage lost {class}; got {:?}",
            class_counts(&workflow).keys().collect::<Vec<_>>()
        );
    }

    // The guide must be the composition reference, never a generated frame.
    let (_, guide) = find_class(&workflow, "LoadImage").expect("the depth guide is a LoadImage");
    assert_eq!(
        guide["inputs"]["image"].as_str(),
        Some(REFERENCE),
        "the depth guide must be the picked reference image"
    );

    let (_, sampler) = find_class(&workflow, "KSampler").expect("a KSampler");
    assert_eq!(sampler["inputs"]["steps"].as_u64(), Some(30));
    assert_eq!(sampler["inputs"]["cfg"].as_f64(), Some(5.5));
    assert_eq!(sampler["inputs"]["sampler_name"].as_str(), Some("euler_ancestral"));
    assert_eq!(sampler["inputs"]["scheduler"].as_str(), Some("normal"));
    assert_eq!(sampler["inputs"]["denoise"].as_f64(), Some(1.0));

    let (_, apply) = find_class(&workflow, "ControlNetApplyAdvanced").expect("a ControlNet apply");
    assert_eq!(apply["inputs"]["strength"].as_f64(), Some(0.8));
    assert_eq!(apply["inputs"]["end_percent"].as_f64(), Some(0.8));
}

#[test]
fn cast_stage_inpaints_one_figure_and_keeps_the_depth_guide() {
    let workflow = build_workflow(&cast_params(), 1040, false);
    dump("cast", &workflow);

    for class in [
        "LoadImage",
        "LoadImageMask",
        "ImageScale",
        "VAEEncode",
        "SetLatentNoiseMask",
        "DepthAnythingV2Preprocessor",
        "ControlNetApplyAdvanced",
        "KSampler",
    ] {
        assert!(
            class_counts(&workflow).contains_key(class),
            "cast stage lost {class}; got {:?}",
            class_counts(&workflow).keys().collect::<Vec<_>>()
        );
    }
    // A cast pass has no empty latent: the latent comes from the previous frame.
    assert!(
        !class_counts(&workflow).contains_key("EmptyLatentImage"),
        "a cast pass must sample the previous frame's masked latent"
    );

    let (_, sampler) = find_class(&workflow, "KSampler").expect("a KSampler");
    assert_eq!(
        sampler["inputs"]["denoise"].as_f64(),
        Some(0.85),
        "0.85 is the verified anatomy cliff: below it the figure does not take, above it hands go to slop"
    );
    let grow = workflow
        .as_object()
        .and_then(|m| m.values().find(|n| n["class_type"] == "GrowMask"));
    assert!(
        grow.is_none(),
        "a casting pass must not dilate: the feather lives in the mask PNG, and \
         GrowMask would eat into the neighbouring figure"
    );

    let (_, apply) = find_class(&workflow, "ControlNetApplyAdvanced").expect("a ControlNet apply");
    assert_eq!(apply["inputs"]["strength"].as_f64(), Some(0.55));
    assert_eq!(apply["inputs"]["end_percent"].as_f64(), Some(0.75));
}

#[test]
fn retouch_stage_repairs_with_a_weak_guide_and_no_dilation() {
    let workflow = build_workflow(&retouch_params(), 1050, false);
    dump("retouch", &workflow);
    let counts = class_counts(&workflow);

    // Same inpaint shape as a casting pass: it is the sampler settings that
    // change, not the graph.
    for class in ["LoadImage", "LoadImageMask", "VAEEncode", "SetLatentNoiseMask", "KSampler"] {
        assert!(
            counts.contains_key(class),
            "retouch stage lost {class}; got {:?}",
            counts.keys().collect::<Vec<_>>()
        );
    }

    let (_, sampler) = find_class(&workflow, "KSampler").expect("a KSampler");
    assert_eq!(
        sampler["inputs"]["denoise"].as_f64(),
        Some(0.8),
        "0.8 rebuilds anatomy in place; at casting denoise the whole figure moves"
    );

    let (_, apply) = find_class(&workflow, "ControlNetApplyAdvanced").expect("a ControlNet apply");
    assert_eq!(
        apply["inputs"]["strength"].as_f64(),
        Some(0.4),
        "the depth guide is halved for a repair: it must hold the pose, not re-draw the figure"
    );
    assert_eq!(apply["inputs"]["end_percent"].as_f64(), Some(0.7));
}

#[test]
fn erase_stage_drops_the_depth_guide_and_dilates_the_mask() {
    let workflow = build_workflow(&erase_params(), 1060, false);
    dump("erase", &workflow);
    let counts = class_counts(&workflow);

    for class in [
        "ControlNetApplyAdvanced",
        "ControlNetLoader",
        "DepthAnythingV2Preprocessor",
    ] {
        assert!(
            !counts.contains_key(class),
            "an erase pass must carry no depth guide: {class} would paint the removed object back"
        );
    }
    // The pass still inpaints: the frame and the (dilated) mask are enough.
    for class in ["LoadImage", "LoadImageMask", "GrowMask", "VAEEncode", "SetLatentNoiseMask"] {
        assert!(
            counts.contains_key(class),
            "erase stage lost {class}; got {:?}",
            counts.keys().collect::<Vec<_>>()
        );
    }

    let grow = workflow
        .as_object()
        .and_then(|m| m.values().find(|n| n["class_type"] == "GrowMask"));
    assert_eq!(
        grow.map(|n| n["inputs"]["expand"].as_u64()),
        Some(Some(8)),
        "an erase mask has to cover the object's antialiased edge"
    );
}

#[test]
fn finish_stage_is_an_anima_img2img_pass_at_half_denoise() {
    let workflow = build_workflow(&finish_params(), 20261214, false);
    dump("finish", &workflow);
    let counts = class_counts(&workflow);

    // routeC loaded the trio with exactly these three nodes; another loader means
    // the payload never reached the Anima architecture path.
    for class in ["UNETLoader", "CLIPLoader", "VAELoader", "VAEEncode", "KSampler"] {
        assert!(
            counts.contains_key(class),
            "finish stage lost {class}; got {:?}",
            counts.keys().collect::<Vec<_>>()
        );
    }
    assert!(
        !counts.contains_key("ControlNetApplyAdvanced"),
        "the finish pass re-styles only; a ControlNet would re-lock the composition"
    );
    assert!(
        !counts.contains_key("CheckpointLoaderSimple"),
        "Anima is split-weights only; a checkpoint loader would load the wrong family"
    );

    let (_, sampler) = find_class(&workflow, "KSampler").expect("a KSampler");
    assert_eq!(
        sampler["inputs"]["denoise"].as_f64(),
        Some(0.55),
        "0.55 is the user's pick: enough re-noise to dissolve the mask seams, little enough to keep the cast"
    );
    assert_eq!(sampler["inputs"]["steps"].as_u64(), Some(30));
    assert_eq!(sampler["inputs"]["cfg"].as_f64(), Some(4.5));
    assert_eq!(sampler["inputs"]["sampler_name"].as_str(), Some("er_sde"));
    assert_eq!(sampler["inputs"]["scheduler"].as_str(), Some("simple"));
}

#[test]
fn every_stage_saves_once_and_never_uses_a_plus_in_the_prefix() {
    // A '+' in filename_prefix breaks /view (404), which silently hides results.
    for (label, params) in [
        ("composition", composition_params()),
        ("cast", cast_params()),
        ("finish", finish_params()),
    ] {
        let workflow = build_workflow(&params, 1000, false);
        let saves: Vec<&Value> = workflow
            .as_object()
            .map(|m| {
                m.values()
                    .filter(|n| {
                        matches!(
                            n["class_type"].as_str(),
                            Some("MooshieSaveImage") | Some("SaveImage")
                        )
                    })
                    .collect()
            })
            .unwrap_or_default();
        assert_eq!(saves.len(), 1, "{label} must save exactly once");
        let prefix = saves[0]["inputs"]["filename_prefix"].as_str().unwrap_or("");
        assert!(
            !prefix.contains('+'),
            "{label} filename_prefix {prefix:?} contains '+' which breaks /view"
        );
        // Found live: the engine answers
        // "Value not in list: bit_depth: '' not in ['8bit', '16bit']" and the whole
        // prompt is rejected. Params built in code (not deserialised JSON) get an
        // empty String default, so the templates have to normalise it.
        let bit_depth = saves[0]["inputs"]["bit_depth"].as_str().unwrap_or("");
        assert!(
            bit_depth == "8bit" || bit_depth == "16bit",
            "{label} save node has bit_depth {bit_depth:?}"
        );
        let format = saves[0]["inputs"]["output_format"].as_str().unwrap_or("");
        assert!(
            !format.is_empty(),
            "{label} save node has an empty output_format"
        );
    }
}

/// Manual hook: write the three API-format graphs so they can be posted straight
/// to the engine and compared with the reference workflow outputs.
#[test]
fn dump_stage_graphs_for_a_live_run() {
    let dir = match std::env::var("COMPOSITION_CAST_DUMP_DIR") {
        Ok(dir) => dir,
        Err(_) => {
            eprintln!("set COMPOSITION_CAST_DUMP_DIR to write the stage graphs");
            return;
        }
    };
    let stages = [
        ("composition", composition_params(), 20261207),
        ("cast", cast_params(), 1040),
        ("retouch", retouch_params(), 1050),
        ("erase", erase_params(), 1060),
        ("finish", finish_params(), 20261214),
    ];
    for (name, params, seed) in stages {
        let workflow = build_workflow(&params, seed, false);
        let path = std::path::Path::new(&dir).join(format!("{name}.json"));
        std::fs::write(&path, serde_json::to_vec_pretty(&workflow).unwrap())
            .expect("write the stage graph");
        println!("wrote {}", path.display());
    }
}
