//! Input that is hardly meant and options the engine changes
//! (model/input_limits.rs, decided 2026-12-26): a warning in `validate` and
//! in the result where an old project file may hold the value, else a
//! refusal; the values the app writes give neither.
#![allow(clippy::disallowed_methods)]

use cslope_engine::api::ctx::RunCtx;
use cslope_engine::api::run_analysis::run_analysis;
use cslope_engine::fem::analysis::analyze_fem;
use cslope_engine::fem::summary::run_fem_summary;
use cslope_engine::model::build_slope::build_slope;
use cslope_engine::model::input_limits::clamped_options;
use cslope_engine::model::reliability::analyse_reliability;
use cslope_engine::types::validate_definition::{validate, Severity};
use cslope_engine::types::validation::validate_material_model;
use cslope_engine::types::{AnalysisResult, AnalysisWarningCode, SlopeDefinition};
use serde_json::{json, Value};

fn simple() -> Value {
    json!({
        "coordinates": [[0.0, 0.0], [0.0, 15.0], [15.0, 15.0], [35.0, 5.0], [50.0, 5.0], [50.0, 0.0]],
        "materials": [{"name": "Soil", "model": {"kind": "mohr-coulomb", "unitWeight": 19.0, "cohesion": 5.0, "frictionAngle": 30.0}}]
    })
}

fn quick() -> Value {
    json!({"method": "Bishop", "iterations": 500, "refinedIterations": 0})
}

fn with(mut v: Value, more: Value) -> Value {
    for (k, x) in more.as_object().unwrap() {
        v[k] = x.clone();
    }
    v
}

fn run(def: &Value, options: Value) -> Result<AnalysisResult, String> {
    let def: SlopeDefinition = serde_json::from_value(def.clone()).unwrap();
    let options = serde_json::from_value(options).unwrap();
    run_analysis(&def, &options, &mut RunCtx::default()).map_err(|e| e.message)
}

/// The messages of the result's warnings with a code.
fn said(r: &AnalysisResult, code: AnalysisWarningCode) -> Vec<String> {
    r.warnings
        .iter()
        .flatten()
        .filter(|w| w.code == code)
        .map(|w| w.message.clone())
        .collect()
}

fn issues(def: &Value, options: &Value, severity: Severity) -> Vec<(String, String)> {
    validate(def, Some(options))
        .into_iter()
        .filter(|i| i.severity == severity)
        .map(|i| (i.path, i.message))
        .collect()
}

/// The warning is in `validate` (at the path) and in the result.
fn warned(def: Value, options: Value, path: &str, text: &str) -> AnalysisResult {
    let w = issues(&def, &options, Severity::Warning);
    assert!(
        w.iter().any(|(p, m)| p == path && m.contains(text)),
        "{path} {text}: {w:?}"
    );
    let r = run(&def, options).unwrap();
    let m = said(&r, AnalysisWarningCode::UnusualInput);
    assert!(m.iter().any(|m| m.contains(text)), "{text}: {m:?}");
    r
}

// ── options held to their range ───────────────────────────────────

#[test]
fn a_clamped_option_is_named_with_the_value_used() {
    let plain = run(&simple(), quick()).unwrap();
    assert!(said(&plain, AnalysisWarningCode::OptionClamped).is_empty());
    for (option, message) in [
        (
            json!({"slices": 5}),
            "Slices: 5 is outside its range; 10 is used instead.",
        ),
        (
            json!({"slices": 10_000_000}),
            "Slices: 10000000 is outside its range; 500 is used instead.",
        ),
        (
            json!({"iterations": 10}),
            "Iterations: 10 is outside its range; 500 is used instead.",
        ),
        (
            json!({"refinedIterations": -1}),
            "Refined iterations: -1 is outside its range; 0 is used instead.",
        ),
        (
            json!({"maxIterations": 2}),
            "Maximum iterations: 2 is outside its range; 6 is used instead.",
        ),
    ] {
        let r = run(&simple(), with(quick(), option.clone())).unwrap();
        assert_eq!(
            said(&r, AnalysisWarningCode::OptionClamped),
            [message],
            "{option}"
        );
    }
    // (no surface is 45 m long here, so the slope is asked, not a result)
    let def: SlopeDefinition = serde_json::from_value(simple()).unwrap();
    let mut slope = build_slope(&def).unwrap();
    slope
        .update_analysis_options(&serde_json::from_value(json!({"minFailureDist": 49})).unwrap())
        .unwrap();
    assert_eq!(
        clamped_options(&slope),
        ["The minimum entry–exit distance 49 m is longer than 0.9 × the length of the ground: the analysis ran with 45 m."]
    );
}

#[test]
fn a_clamped_number_of_samples_is_named() {
    let def: SlopeDefinition = serde_json::from_value(simple()).unwrap();
    let options = serde_json::from_value(quick()).unwrap();
    let vars =
        serde_json::from_value::<Vec<_>>(json!([{"material": 0, "field": "cohesion", "sd": 1}]))
            .unwrap();
    let run = |samples: f64| {
        let ro =
            serde_json::from_value(json!({"method": "monte-carlo", "samples": samples})).unwrap();
        analyse_reliability(&def, &options, &vars, &ro, &mut RunCtx::default())
            .unwrap()
            .warnings
    };
    assert_eq!(
        run(3.0),
        ["Samples: 3 is outside its range; 10 is used instead."]
    );
    assert!(run(10.0).is_empty());
}

#[test]
fn partial_factors_and_iterations_that_are_hardly_meant_are_named() {
    let factors = |cu: f64, variable: f64| json!({"partialFactors": {"cu": cu, "cohesion": 1, "tanPhi": 1, "variableLoad": variable}});
    for (options, path, text) in [
        (
            factors(15.0, 1.0),
            "/options/partialFactors/cu",
            "γcu is 15",
        ),
        (
            factors(0.1, 1.0),
            "/options/partialFactors/cu",
            "γcu is 0.1",
        ),
        (
            factors(1.0, 14.0),
            "/options/partialFactors/variableLoad",
            "γQ is 14",
        ),
        (
            json!({"maxIterations": 1001}),
            "/options/maxIterations",
            "Maximum iterations: 1001 is more than 1000",
        ),
    ] {
        warned(simple(), with(quick(), options), path, text);
    }
    for options in [
        factors(1.5, 0.001),
        factors(0.2, 10.0),
        json!({"maxIterations": 1000}),
    ] {
        let r = run(&simple(), with(quick(), options)).unwrap();
        assert!(said(&r, AnalysisWarningCode::UnusualInput).is_empty());
    }
}

/// The value is an error in `validate` (at the path) and stops the run.
fn refused(def: Value, options: Value, path: &str, text: &str) {
    let e = issues(&def, &options, Severity::Error);
    assert!(e.iter().any(|(p, _)| p == path), "{path}: {e:?}");
    let e = run(&def, options).unwrap_err();
    assert!(e.contains(text), "{text}: {e}");
}

#[test]
fn a_tolerance_outside_its_range_is_refused() {
    for (t, text) in [
        (
            1e-300,
            "tolerance must be between 1e-12 and 0.5, not 1e-300.",
        ),
        (1e-17, "not 1e-17."),
        (1.0, "not 1."),
    ] {
        refused(
            simple(),
            with(quick(), json!({"tolerance": t})),
            "/options/tolerance",
            text,
        );
    }
    refused(
        simple(),
        with(
            quick(),
            json!({"tolerance": 1e-9, "maxIterations": 100_000}),
        ),
        "/options/maxIterations",
        "maxIterations must be at most 1000 with a tolerance below 0.001, not 100000.",
    );
    // what a convergence study or a project file may hold runs
    for o in [
        json!({"tolerance": 1e-12, "maxIterations": 1000}),
        json!({"tolerance": 0.5}),
        json!({"tolerance": 0.001, "maxIterations": 1e300}),
    ] {
        let r = run(&simple(), with(quick(), o)).unwrap();
        assert!((r.min_fos - 1.703).abs() < 0.01, "{}", r.min_fos);
    }
}

// ── material models ───────────────────────────────────────────────

fn soil(model: Value) -> Value {
    with(
        simple(),
        json!({"materials": [{"name": "Soil", "model": model}]}),
    )
}

fn anisotropic(points: Value) -> Value {
    soil(
        json!({"kind": "anisotropic-function", "unitWeight": 19, "cohesion": 5, "frictionAngle": 30, "modifierFunction": points}),
    )
}

fn shansep(more: Value) -> Value {
    soil(with(
        json!({"kind": "shansep", "unitWeight": 19, "ratio": 0.3}),
        more,
    ))
}

fn spatial(points: Value) -> Value {
    soil(json!({"kind": "spatial-mohr-coulomb", "unitWeight": 19, "dataPoints": points}))
}

const MODEL: &str = "/materials/0/model";

#[test]
fn angles_and_shansep_tables_that_are_hardly_meant_are_named() {
    for (def, text) in [
        (
            anisotropic(json!([[-90, 1], [500, 0.8]])),
            "point 2: the angle is 500°",
        ),
        (
            anisotropic(json!([[0, 1], [-90, 0.8]])),
            "the angles do not increase from point to point",
        ),
        (
            anisotropic(json!([[-90, 1], [0, 1], [0, 0.8], [90, 0.8]])),
            "two points have the angle 0° with different factors",
        ),
        (
            soil(
                json!({"kind": "undrained", "unitWeight": 19, "undrainedShearStrength": 60, "anisotropy": [[-500, 1], [90, 0.8]]}),
            ),
            "Anisotropy, point 1: the angle is -500°",
        ),
        (
            shansep(json!({"exponent": 50, "ocr": 1.1})),
            "The SHANSEP exponent m is 50",
        ),
        (
            shansep(json!({"exponent": -5, "ocr": 2})),
            "The SHANSEP exponent m is -5",
        ),
        (
            shansep(json!({"ocrByElevation": [[0, 0], [15, 2]]})),
            "OCR against elevation, point 1: the OCR is 0",
        ),
        (
            shansep(json!({"suByStress": [[-10, 20], [300, 60]]})),
            "point 1: the stress is negative (-10 kPa)",
        ),
    ] {
        warned(def, quick(), MODEL, text);
    }
}

#[test]
fn realistic_functions_give_no_note() {
    for def in [
        anisotropic(json!([[-90, 1], [-30, 1], [30, 0.7], [90, 0.7]])),
        shansep(json!({"exponent": 0.8, "ocrByElevation": [[0, 1], [15, 3]]})),
        shansep(json!({"exponent": 1, "suByStress": [[0, 10], [300, 60]]})),
        spatial(json!([[0, 0, 5, 0, 15], [50, 0, 5, 45, 27]])),
    ] {
        let r = run(&def, quick()).unwrap();
        assert!(said(&r, AnalysisWarningCode::UnusualInput).is_empty());
        let w = issues(&def, &quick(), Severity::Warning);
        assert!(w.is_empty(), "{w:?}");
    }
}

#[test]
fn spatial_points_that_are_hardly_meant_are_named_and_stay_valid() {
    warned(
        spatial(json!([[0, 0, 1, 90, 18]])),
        quick(),
        MODEL,
        "Data point 1: the friction angle (φ) is 90°",
    );
    warned(
        spatial(json!([[0, 0, 1, 30, 18], [5, 0, 1, 30, 500.5]])),
        quick(),
        MODEL,
        "Data point 2: the unit weight (γ) is 500.5 kN/m³",
    );
    // not errors: the project readers drop an earlier stage's material that
    // has any, and an old file keeps its stage (tests/earlier_stage.rs of
    // cslope-project)
    let model = serde_json::from_value(
        json!({"kind": "spatial-mohr-coulomb", "unitWeight": 19, "dataPoints": [[0, 0, 1, 95, 600]]}),
    )
    .unwrap();
    assert!(validate_material_model(&model).is_empty());
    // in an earlier stage the note says so
    let stage = spatial(json!([[0, 0, 1, 95, 18]]));
    let def = with(simple(), json!({"earlierStage": stage}));
    warned(
        def,
        quick(),
        "/earlierStage/materials/0/model",
        "Earlier stage: Material \"Soil\": Data point 1",
    );
}

// ── counts ────────────────────────────────────────────────────────

/// 200 000 loads ended the process for want of memory; an outline of
/// 2 000 000 points never ended.
#[test]
fn a_count_that_cannot_be_analysed_is_refused() {
    let line = |n: usize| -> Vec<[f64; 2]> {
        (0..n)
            .map(|i| [50.0 * i as f64 / (n - 1) as f64, 8.0])
            .collect()
    };
    let load = json!({"magnitude": 1, "x1": 2, "x2": 10});
    for (more, path, text) in [
        (
            json!({"udls": vec![load; 200_000]}),
            "/udls",
            "udls has 200000 entries: at most 50000 can be analyzed.",
        ),
        (
            json!({"waterTable": {"mode": "custom", "value": line(100_001)}}),
            "/waterTable/value",
            "waterTable/value has 100001 entries: at most 100000",
        ),
        (
            json!({"materialBoundaries": [{"coordinates": line(100_001), "materialName": ""}]}),
            "/materialBoundaries/0/coordinates",
            "materialBoundaries/0/coordinates has 100001 entries",
        ),
        (
            json!({"earlierStage": with(simple(), json!({"coordinates": line(100_001)}))}),
            "/earlierStage/coordinates",
            "Earlier stage: coordinates has 100001 entries",
        ),
    ] {
        refused(with(simple(), more), quick(), path, text);
    }
}

// ── far coordinates, loads, water ─────────────────────────────────

fn shifted(d: f64) -> Value {
    let mut def = simple();
    for p in def["coordinates"].as_array_mut().unwrap() {
        p[0] = json!(p[0].as_f64().unwrap() + d);
    }
    def
}

#[test]
fn coordinates_far_from_the_origin_are_named() {
    for d in [6.5e9, -1e9] {
        warned(
            shifted(d),
            quick(),
            "/coordinates",
            "m from the origin: beyond 1e8 m",
        );
    }
    // a national grid in metres
    let r = run(&shifted(6.5e6), quick()).unwrap();
    assert!(said(&r, AnalysisWarningCode::UnusualInput).is_empty());
}

#[test]
fn an_inclined_line_load_below_the_model_is_named() {
    let at = |y: f64, angle: f64| {
        with(
            simple(),
            json!({"lineLoads": [{"magnitude": 10, "x": 10, "angle": angle, "y": y}]}),
        )
    };
    warned(
        at(-5.0, 45.0),
        quick(),
        "/lineLoads/0/y",
        "Line load 1 acts at y = -5, below the model's base (y = 0)",
    );
    // on the ground, or vertical (y changes nothing)
    for def in [at(15.0, 45.0), at(-5.0, 0.0)] {
        let r = run(&def, quick()).unwrap();
        assert!(said(&r, AnalysisWarningCode::UnusualInput).is_empty());
    }
}

#[test]
fn water_before_a_drawdown_that_lies_below_the_water_after_is_named() {
    let at = |before: f64| {
        with(
            simple(),
            json!({
                "waterTable": {"mode": "custom", "value": [[0, 8], [50, 8]]},
                "rapidDrawdown": {"waterBefore": [[0, before], [50, before]]}
            }),
        )
    };
    let warned = |before: f64| {
        issues(&at(before), &quick(), Severity::Warning)
            .iter()
            .any(|(p, m)| {
                p == "/rapidDrawdown/waterBefore" && m.contains("lies below the water after")
            })
    };
    assert!(warned(6.0));
    assert!(!warned(8.0));
    assert!(!warned(12.0));
}

#[test]
fn a_used_head_line_of_one_point_is_named() {
    let def = with(
        simple(),
        json!({"waternet": {"headLines": [{"id": "h", "points": [[0, 8]]}], "referenceLines": [], "phreaticLineId": "h"}}),
    );
    let w = issues(&def, &quick(), Severity::Warning);
    assert!(
        w.iter().any(|(p, m)| p == "/waternet/headLines/0/points"
            && m.contains("has one point: its head, 8 m")),
        "{w:?}"
    );
}

#[test]
fn a_sampled_friction_angle_stays_below_90_degrees() {
    let def: SlopeDefinition = serde_json::from_value(simple()).unwrap();
    let options = serde_json::from_value(quick()).unwrap();
    let ro = serde_json::from_value(json!({"method": "monte-carlo", "samples": 10})).unwrap();
    let run = |max: f64| {
        let vars = serde_json::from_value::<Vec<_>>(
            json!([{"material": 0, "field": "frictionAngle", "sd": 3, "max": max}]),
        )
        .unwrap();
        analyse_reliability(&def, &options, &vars, &ro, &mut RunCtx::default())
    };
    assert_eq!(
        run(95.0).unwrap_err().message,
        "Random variable 1 (frictionAngle): the maximum must be less than 90°, not 95."
    );
    assert!(run(89.9).is_ok());
}

// ── finite element settings ───────────────────────────────────────

fn fem(more: Value) -> Value {
    let settings = with(
        json!({"enabled": true, "flowRule": "davis-b", "youngsModulus": 1e5, "poissonsRatio": 0.3,
               "dilationAngle": 0, "tensionCutoff": true, "refinementLevels": 0, "elementSize": 5}),
        more,
    );
    with(quick(), json!({ "fem": settings }))
}

/// The analysis with these settings: its warnings or its error.
fn run_fem(options: &Value) -> Result<Vec<String>, String> {
    let def: SlopeDefinition = serde_json::from_value(simple()).unwrap();
    let settings = serde_json::from_value(options["fem"].clone()).unwrap();
    run_fem_summary(&def, &settings, &mut RunCtx::default())
        .map(|r| r.warnings)
        .map_err(|e| e.message)
}

#[test]
fn finite_element_settings_that_cannot_be_meant_are_refused() {
    let k0 = |more: Value| with(json!({"initialStress": "k0"}), more);
    for (more, path, text) in [
        (
            json!({"refinementLevels": 4}),
            "/options/fem",
            "must be at most 3, not 4",
        ),
        (
            json!({"poissonsRatio": 0.499}),
            "/options/fem",
            "must be at most 0.495, not 0.499",
        ),
        (
            k0(json!({"k0": 1e7})),
            "/options/fem",
            "K0 (k0) must be at most 5, not 10000000",
        ),
        (
            json!({"elementSize": 0.001}),
            "/options/fem/elementSize",
            "elements: at most 2000000 can be analyzed. Choose at least",
        ),
        (
            k0(json!({"originalGroundLevel": 1e7})),
            "/options/fem/originalGroundLevel",
            "10000000 m is more than 100000 m above the model",
        ),
    ] {
        let o = fem(more);
        let found = issues(&simple(), &o, Severity::Error);
        assert!(
            found.iter().any(|(p, m)| p == path && m.contains(text)),
            "{found:?}"
        );
        let e = run_fem(&o).unwrap_err();
        assert!(e.contains(text), "{e}");
    }
}

#[test]
fn finite_element_settings_that_are_hardly_meant_are_named() {
    for (more, path, text) in [
        (
            json!({"elementSize": 100}),
            "/options/fem/elementSize",
            "is more than half the model's height",
        ),
        (
            json!({"dilationAngle": -20}),
            "/options/fem/dilationAngle",
            "-20° is outside 0° to 60°",
        ),
        (
            json!({"initialStress": "k0", "originalGroundLevel": 1000}),
            "/options/fem/originalGroundLevel",
            "1000 m is more than 10 times the model's height above the ground",
        ),
    ] {
        let o = fem(more);
        let found = issues(&simple(), &o, Severity::Warning);
        assert!(
            found.iter().any(|(p, m)| p == path && m.contains(text)),
            "{found:?}"
        );
        let w = run_fem(&o).unwrap();
        assert!(w.iter().any(|m| m.contains(text)), "{w:?}");
    }
    // a fine mesh is only named by the validation here: it takes minutes
    let fine = issues(
        &simple(),
        &fem(json!({"elementSize": 0.12})),
        Severity::Warning,
    );
    assert!(
        fine.iter()
            .any(|(p, m)| p == "/options/fem/elementSize" && m.contains("may take minutes or more")),
        "{fine:?}"
    );
    // settings as the app offers them
    for more in [
        json!({}),
        json!({"elementSize": 0.5}),
        json!({"elementSize": null}),
        json!({"poissonsRatio": 0.49, "dilationAngle": 60, "refinementLevels": 3}),
        json!({"initialStress": "k0", "k0": 5, "originalGroundLevel": 40}),
    ] {
        let o = fem(more);
        for severity in [Severity::Error, Severity::Warning] {
            let found = issues(&simple(), &o, severity);
            assert!(
                !found.iter().any(|(p, _)| p.starts_with("/options/fem")),
                "{found:?}"
            );
        }
    }
    // an unusual value of the definition is named with this result too
    let mut def = simple();
    for p in def["coordinates"].as_array_mut().unwrap() {
        p[0] = json!(p[0].as_f64().unwrap() + 2e8);
    }
    let def: SlopeDefinition = serde_json::from_value(def).unwrap();
    let settings = serde_json::from_value(fem(json!({}))["fem"].clone()).unwrap();
    let w = run_fem_summary(&def, &settings, &mut RunCtx::default())
        .unwrap()
        .warnings;
    assert!(w[0].contains("m from the origin"), "{w:?}");
}

#[test]
fn a_count_that_is_not_whole_is_named_when_another_is_used() {
    let r = run(&simple(), with(quick(), json!({"slices": 30.4}))).unwrap();
    assert_eq!(
        said(&r, AnalysisWarningCode::OptionClamped),
        ["Slices: 30.4 is not a whole number; 30 is used instead."]
    );
    // (used as given)
    let o = with(
        quick(),
        json!({"iterations": 1000.5, "maxIterations": 15.5}),
    );
    let r = run(&simple(), o).unwrap();
    assert!(said(&r, AnalysisWarningCode::OptionClamped).is_empty());
}

#[test]
fn the_validation_names_too_few_iterations_as_the_result_does() {
    let o = with(quick(), json!({"maxIterations": 2}));
    let text = "Maximum iterations: 2 is outside its range; 6 is used instead.";
    let r = run(&simple(), o.clone()).unwrap();
    assert_eq!(said(&r, AnalysisWarningCode::OptionClamped), [text]);
    let w = issues(&simple(), &o, Severity::Warning);
    assert!(
        w.contains(&("/options/maxIterations".into(), text.into())),
        "{w:?}"
    );
}

#[test]
fn refused_options_leave_nothing_behind() {
    let def: SlopeDefinition = serde_json::from_value(with(
        simple(),
        json!({
            "waterTable": {"mode": "custom", "value": [[0, 5], [50, 5]]},
            "rapidDrawdown": {"waterBefore": [[0, 8], [50, 8]]}
        }),
    ))
    .unwrap();
    let mut slope = build_slope(&def).unwrap();
    let patch = |v: Value| serde_json::from_value(v).unwrap();
    slope
        .update_analysis_options(&patch(json!({"slices": 40})))
        .unwrap();
    let given = slope.options_given().clone();
    for bad in [
        json!({"slices": 5, "tolerance": 0}),
        json!({"slices": 5, "maxIterations": 5000, "tolerance": 1e-9}),
        // (a check after the counts are set)
        json!({"slices": 5, "minSlipDepth": -1}),
        json!({"slices": 5, "partialFactors": {"cu": -1, "cohesion": 1, "tanPhi": 1, "variableLoad": 1}}),
    ] {
        slope.update_analysis_options(&patch(bad)).unwrap_err();
        assert_eq!(slope.options_given(), &given);
        assert!(clamped_options(&slope).is_empty());
        for s in [&slope, slope.drawdown_before().unwrap()] {
            assert_eq!((s.slice_count(), s.max_iterations()), (40.0, 15.0));
        }
    }
}

#[test]
fn points_of_the_waternet_and_the_custom_surfaces_are_counted() {
    let line = |n: usize| vec![[1.0, 8.0]; n];
    let net = |heads: Value, references: Value| json!({"waternet": {"headLines": heads, "referenceLines": references}});
    let head = json!({"id": "h", "points": [[0, 8]]});
    for (more, path) in [
        (
            net(json!([{"id": "h", "points": line(100_001)}]), json!([])),
            "/waternet/headLines/0/points",
        ),
        (
            net(json!([head]), json!([{"points": line(100_001)}])),
            "/waternet/referenceLines/0/points",
        ),
        (
            net(json!(vec![head.clone(); 10_001]), json!([])),
            "/waternet/headLines",
        ),
        (
            net(
                json!([head]),
                json!(vec![json!({"points": line(2)}); 10_001]),
            ),
            "/waternet/referenceLines",
        ),
        (
            json!({"customSurfaces": [{"points": line(100_001)}]}),
            "/customSurfaces/0/points",
        ),
    ] {
        refused(with(simple(), more), quick(), path, "can be analyzed.");
    }
}

/// `analyze_fem` with options of its own, as Python's `Slope.fem`.
#[test]
fn the_options_of_a_finite_element_analysis_have_the_same_limits() {
    let def: SlopeDefinition = serde_json::from_value(simple()).unwrap();
    let slope = build_slope(&def).unwrap();
    let run = |more: Value| {
        let o = serde_json::from_value(with(json!({"elementSize": 5}), more)).unwrap();
        analyze_fem(&slope, &o, &mut RunCtx::default())
            .map(|r| r.factor_of_safety)
            .map_err(|e| e.message)
    };
    let nu = |v: f64| json!({"materialParameters": {"*": {"poissonsRatio": v}}});
    for (more, text) in [
        (json!({"initialStress": "k0", "k0": 1e4}), "K0 (k0) must be at most 5, not 10000."),
        (json!({"adaptive": {"levels": 4}}), "The number of refinements (adaptive.levels) must be from 0 to 3, not 4."),
        (json!({"elementSize": 0.001}), "at most 2000000 can be analyzed"),
        (nu(0.499), "Poisson's ratio of material \"Soil\" (poissonsRatio) must be at most 0.495, not 0.499."),
        (nu(0.6), "invalid elastic parameters for material \"Soil\""),
    ] {
        let e = run(more).unwrap_err();
        assert!(e.contains(text), "{e}");
    }
    assert!(run(nu(0.495)).is_ok());
}

/// The default element size of a long, low model is as fine as a given one.
#[test]
fn the_default_element_size_is_counted_too() {
    let long = |x: f64| {
        json!({
            "coordinates": [[0, 0], [0, 10], [50, 10], [60, 5], [x, 5], [x, 0]],
            "materials": simple()["materials"]
        })
    };
    let o = fem(json!({"elementSize": null}));
    let at = "/options/fem/elementSize";
    let find = |x: f64, s: Severity| {
        let found = issues(&long(x), &o, s);
        found.into_iter().find(|(p, _)| p == at).map(|(_, m)| m)
    };
    assert_eq!(find(400.0, Severity::Warning), None);
    let w = find(10_000.0, Severity::Warning).unwrap();
    assert!(
        w.contains("a twentieth of the model's height (0.5 m), gives about 5.0e5 elements"),
        "{w}"
    );
    // (2000 times the height ran in 3 minutes: not refused)
    assert_eq!(find(20_000.0, Severity::Error), None);
    let e = find(100_000.0, Severity::Error).unwrap();
    assert!(e.contains("at most 2000000 can be analyzed"), "{e}");
    let def: SlopeDefinition = serde_json::from_value(long(100_000.0)).unwrap();
    let settings = serde_json::from_value(o["fem"].clone()).unwrap();
    let direct = analyze_fem(
        &build_slope(&def).unwrap(),
        &Default::default(),
        &mut RunCtx::default(),
    );
    for m in [
        run_fem_summary(&def, &settings, &mut RunCtx::default())
            .unwrap_err()
            .message,
        direct.unwrap_err().message,
    ] {
        assert!(m.contains("at most 2000000 can be analyzed"), "{m}");
    }
}
