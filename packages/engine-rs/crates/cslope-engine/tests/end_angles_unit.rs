//! The largest entry and exit angles of a slip surface (`maxEntryAngle`,
//! `maxExitAngle`), for every kind of surface, and the warning
//! "steep-drained-end" when they are not set (SGI Vägledning 8, pp. 57–58;
//! USACE EM 1110-2-1902, 2003, eq. C-32).
#![allow(clippy::disallowed_methods)]

mod common;
mod model_core_support;

use cslope_engine::api::ctx::RunCtx;
use cslope_engine::api::run_analysis::run_analysis;
use cslope_engine::model::build_slope::build_slope;
use cslope_engine::model::canonical::to_canonical_slope_definition;
use cslope_engine::model::result_warnings::analysis_warnings;
use cslope_engine::model::slope::{AnalysisOptionsPatch, SearchPlane, Slope};
use cslope_engine::model::solvers::analyse_slope;
use cslope_engine::model::surface::{end_inclinations, END_ANGLE_TOLERANCE};
use cslope_engine::types::{AnalysisWarningCode, SlopeDefinition, SurfaceRejection};
use model_core_support::close;
use serde_json::{json, Value};

fn with(mut a: Value, b: Value) -> Value {
    for (k, v) in b.as_object().unwrap() {
        a[k] = v.clone();
    }
    a
}

fn soil(c: f64, phi: f64) -> Value {
    json!({ "kind": "mohr-coulomb", "unitWeight": 20, "cohesion": c, "frictionAngle": phi })
}

fn clay(su: f64) -> Value {
    json!({ "kind": "undrained", "unitWeight": 20, "undrainedShearStrength": su })
}

/// 10 m high, 1:1.5, the crest at x < 10 and the toe at (25, 0).
fn slope_def(material: Value) -> Value {
    json!({
        "orientation": "ltr",
        "coordinates": [[-10, -10], [-10, 10], [10, 10], [25, 0], [45, 0], [45, -10]],
        "materials": [{ "name": "M", "model": material }],
        "regionAssignments": [{ "point": [0, 0], "materialName": "M" }],
    })
}

fn slope(def: &Value, options: Value) -> Slope {
    let def: SlopeDefinition = serde_json::from_value(def.clone()).unwrap();
    let mut s = build_slope(&to_canonical_slope_definition(&def, None).unwrap()).unwrap();
    let patch: AnalysisOptionsPatch = serde_json::from_value(options).unwrap();
    s.update_analysis_options(&patch).unwrap();
    s
}

fn analysed(def: &Value, options: Value) -> Slope {
    let mut s = slope(def, options);
    analyse_slope(&mut s, &mut RunCtx::default()).unwrap();
    s
}

fn critical(s: &Slope) -> &SearchPlane {
    let p = &s.search()[0];
    assert!(p.fos.is_some(), "{:?}", p.rejection);
    p
}

fn ends(p: &SearchPlane) -> [f64; 2] {
    end_inclinations(p, p.slices.as_deref().unwrap()).unwrap()
}

/// The only surface of a definition with one circle.
fn circle(def: Value, [cx, cy, radius]: [f64; 3], options: Value) -> SearchPlane {
    let def = with(
        def,
        json!({ "customSearchPlanes": [{ "cx": cx, "cy": cy, "radius": radius }], "customPlanesOnly": true }),
    );
    analysed(&def, options).search()[0].clone()
}

/// The only surface of a definition with one polyline.
fn polyline(def: Value, points: Value, options: Value) -> SearchPlane {
    let def = with(
        def,
        json!({ "customSurfaces": [{ "points": points }], "customPlanesOnly": true }),
    );
    analysed(&def, options).search()[0].clone()
}

/// Centre (22, 16) through the toe: enters at x = 22 − √(265 − 36).
fn toe_circle() -> [f64; 3] {
    [22.0, 16.0, 265f64.sqrt()]
}

/// Centre (16, 12), radius 15 through the toe: rises there at asin(9/15).
const STEEP_EXIT: [f64; 3] = [16.0, 12.0, 15.0];

// ── The options ───────────────────────────────────────────────────

#[test]
fn no_limit_is_the_default_and_a_limit_is_below_90() {
    let d = slope_def(soil(10.0, 30.0));
    for o in [json!({}), json!({ "maxEntryAngle": 0, "maxExitAngle": 0 })] {
        let s = slope(&d, o);
        assert_eq!((s.max_entry_angle(), s.max_exit_angle()), (None, None));
    }
    let mut s = slope(&d, json!({ "maxEntryAngle": 60, "maxExitAngle": 30 }));
    assert_eq!(
        (s.max_entry_angle(), s.max_exit_angle()),
        (Some(60.0), Some(30.0))
    );
    for key in ["maxEntryAngle", "maxExitAngle"] {
        for v in [90.0, -1.0] {
            let patch: AnalysisOptionsPatch = serde_json::from_value(json!({ key: v })).unwrap();
            let e = s.update_analysis_options(&patch).unwrap_err();
            assert_eq!(e.message, format!("{key} must be ≥ 0 and less than 90°"));
        }
    }
}

#[test]
fn no_limit_changes_nothing() {
    let d = slope_def(soil(10.0, 30.0));
    let text = |o| format!("{:?}", analysed(&d, o).search());
    assert_eq!(
        text(json!({})),
        text(json!({ "maxEntryAngle": 0, "maxExitAngle": 0 }))
    );
}

// ── Where the inclination is measured ─────────────────────────────

#[test]
fn a_circles_ends_are_its_tangents_there() {
    let p = circle(slope_def(soil(10.0, 30.0)), toe_circle(), json!({}));
    let [entry, exit] = ends(&p);
    // by hand: tan of the entry = 15.1327/6, sin of the exit = 3/16.2788
    close(entry, 68.3721, 3);
    close(exit, 10.6197, 3);
    // the slices' chords are flatter: the tangent does not depend on them
    let first = &p.slices.as_ref().unwrap()[0];
    assert!(first.alpha.to_degrees() < entry - 0.5);
    let fine = circle(
        slope_def(soil(10.0, 30.0)),
        toe_circle(),
        json!({ "slices": 100 }),
    );
    assert_eq!(ends(&fine), [entry, exit]);
    close(
        ends(&circle(slope_def(soil(10.0, 30.0)), STEEP_EXIT, json!({})))[1],
        36.8699,
        3,
    );
}

#[test]
fn a_polylines_ends_are_its_outer_segments_and_a_crack_moves_the_entry() {
    let d = slope_def(soil(10.0, 30.0));
    let points = json!([[4, 10], [8, 4], [20, -3], [25, 0]]);
    let [entry, exit] = ends(&polyline(d.clone(), points.clone(), json!({})));
    close(entry, 56.3099, 3); // 6/4
    close(exit, 30.9638, 3); // 3/5
                             // a crack 7 m deep is on the second segment (7/12)
    let [entry, _] = ends(&polyline(d, points, json!({ "tensionCrackDepth": 7 })));
    close(entry, 30.2564, 3);
}

// ── Every kind of surface ─────────────────────────────────────────

#[test]
fn a_custom_circle_steeper_than_a_limit_has_no_factor_and_its_own_reason() {
    let d = || slope_def(soil(10.0, 30.0));
    let run = |c, o| circle(d(), c, o);
    let p = run(toe_circle(), json!({ "maxEntryAngle": 68 }));
    assert_eq!(p.fos, None);
    assert_eq!(p.rejection, Some(SurfaceRejection::EntryTooSteep));
    let p = run(STEEP_EXIT, json!({ "maxExitAngle": 36 }));
    assert_eq!(p.rejection, Some(SurfaceRejection::ExitTooSteep));
    // the entry first when both are too steep
    let p = run(
        STEEP_EXIT,
        json!({ "maxEntryAngle": 60, "maxExitAngle": 30 }),
    );
    assert_eq!(p.rejection, Some(SurfaceRejection::EntryTooSteep));
    // no steeper than the limits: the same factor as without them
    let free = run(toe_circle(), json!({})).fos;
    assert!(free.is_some());
    assert_eq!(
        run(
            toe_circle(),
            json!({ "maxEntryAngle": 69, "maxExitAngle": 11 })
        )
        .fos,
        free
    );
}

#[test]
fn the_results_list_says_why_a_custom_surface_has_no_factor() {
    let [cx, cy, radius] = toe_circle();
    let def = with(
        slope_def(soil(10.0, 30.0)),
        json!({
            "customSearchPlanes": [
                { "cx": cx, "cy": cy, "radius": radius },
                { "cx": 16, "cy": 12, "radius": 15 },
            ],
        }),
    );
    let def: SlopeDefinition = serde_json::from_value(def).unwrap();
    let run = |o| {
        let patch: AnalysisOptionsPatch = serde_json::from_value(o).unwrap();
        run_analysis(&def, &patch, &mut RunCtx::default()).unwrap()
    };
    let reason = |o, i: usize| run(o).custom_surfaces.unwrap()[i].reason.clone();
    assert_eq!(
        reason(json!({ "maxEntryAngle": 60 }), 0).as_deref(),
        Some("the surface is steeper at its entry than the largest entry angle")
    );
    assert_eq!(
        reason(json!({ "maxExitAngle": 30 }), 1).as_deref(),
        Some("the surface is steeper at its exit than the largest exit angle")
    );
    assert_eq!(reason(json!({}), 0), None);
}

#[test]
fn a_custom_polyline_is_held_to_the_limits() {
    let run = |o| {
        polyline(
            slope_def(soil(10.0, 30.0)),
            json!([[4, 10], [8, 4], [20, -3], [25, 0]]),
            o,
        )
        .rejection
    };
    assert_eq!(
        run(json!({ "maxEntryAngle": 57, "maxExitAngle": 31 })),
        None
    );
    assert_eq!(
        run(json!({ "maxEntryAngle": 56 })),
        Some(SurfaceRejection::EntryTooSteep)
    );
    assert_eq!(
        run(json!({ "maxExitAngle": 30 })),
        Some(SurfaceRejection::ExitTooSteep)
    );
}

/// Every surface with a factor is within the limits, and some were not.
fn assert_held(s: &Slope, max_entry: f64, max_exit: f64) {
    let mut left_out = 0;
    for p in s.search() {
        if p.fos.is_some() {
            let [entry, exit] = ends(p);
            assert!(entry <= max_entry + END_ANGLE_TOLERANCE, "entry {entry}");
            assert!(exit <= max_exit + END_ANGLE_TOLERANCE, "exit {exit}");
        }
        if matches!(
            p.rejection,
            Some(SurfaceRejection::EntryTooSteep | SurfaceRejection::ExitTooSteep)
        ) {
            left_out += 1;
        }
    }
    assert!(left_out > 0);
}

#[test]
fn the_circle_search_keeps_to_the_limits_in_both_directions() {
    let d = slope_def(soil(10.0, 20.0));
    let free = analysed(&d, json!({}));
    let [entry, _] = ends(critical(&free));
    assert!(entry > 60.0, "{entry}");
    let o = json!({ "maxEntryAngle": 55, "maxExitAngle": 5 });
    let held = analysed(&d, o.clone());
    assert_held(&held, 55.0, 5.0);
    // fewer surfaces: the minimum can only rise
    assert!(critical(&held).fos > critical(&free).fos);

    let mirrored = json!({
        "orientation": "rtl",
        "coordinates": [[10, -10], [10, 10], [-10, 10], [-25, 0], [-45, 0], [-45, -10]],
        "materials": [{ "name": "M", "model": soil(10.0, 20.0) }],
        "regionAssignments": [{ "point": [0, 0], "materialName": "M" }],
    });
    let other = analysed(&mirrored, o);
    assert_held(&other, 55.0, 5.0);
    close(
        critical(&other).fos.unwrap(),
        critical(&held).fos.unwrap(),
        4,
    );
}

#[test]
fn the_non_circular_optimisation_keeps_to_the_limits() {
    let d = slope_def(soil(10.0, 20.0));
    let o = json!({
        "method": "Morgenstern-Price", "intersliceFunction": "constant",
        "nonCircularOptimization": true, "iterations": 500, "refinedIterations": 200,
    });
    let free = analysed(&d, o.clone());
    let [_, exit] = ends(critical(&free));
    assert!(exit > 10.0, "{exit}");
    let held = analysed(
        &d,
        with(o, json!({ "maxEntryAngle": 50, "maxExitAngle": 10 })),
    );
    assert_eq!(critical(&held).optimised, Some(true));
    assert_held(&held, 50.0, 10.0);
}

#[test]
fn a_composite_circle_is_held_to_the_limits() {
    let def = json!({
        "orientation": "ltr",
        "coordinates": [[0, 0], [0, 20], [20, 20], [40, 10], [70, 10], [70, 0]],
        "materials": [
            { "name": "Soil", "model": soil(10.0, 25.0) },
            { "name": "Rock", "model": { "kind": "impenetrable", "unitWeight": 24 } },
        ],
        "materialBoundaries": [{ "coordinates": [[-1, 4], [71, 4]], "materialName": "" }],
        "regionAssignments": [{ "point": [1, 15], "materialName": "Soil" }, { "point": [1, 2], "materialName": "Rock" }],
    });
    let run = |o| circle(def.clone(), [32.0, 22.0, 21.0], o);
    let p = run(json!({}));
    assert!(p.fos.is_some() && p.composite.is_some());
    // sin = √(21² − 2²)/21 and √(21² − 12²)/21
    let [entry, exit] = ends(&p);
    close(entry, 84.5348, 3);
    close(exit, 55.1501, 3);
    assert_eq!(
        run(json!({ "maxEntryAngle": 84 })).rejection,
        Some(SurfaceRejection::EntryTooSteep)
    );
    assert_eq!(
        run(json!({ "maxExitAngle": 55 })).rejection,
        Some(SurfaceRejection::ExitTooSteep)
    );
    assert_eq!(
        run(json!({ "maxEntryAngle": 85, "maxExitAngle": 56 })).fos,
        p.fos
    );
}

/// The slope of issue #300: φ = 0, a block search with steep active angles.
fn block_def(material: Value) -> Value {
    json!({
        "orientation": "rtl",
        "coordinates": [[-10, -8], [-10, 0], [0, 0], [4, 10], [30, 10], [30, -8]],
        "materials": [{ "name": "M", "model": material }],
        "regionAssignments": [{ "point": [0, -4], "materialName": "M" }],
        "blockSearchObjects": [
            { "points": [[0.05, 0.02], [0.6, 0.02], [0.6, 0.6], [0.05, 0.6]] },
            { "points": [[1.2, 1.5], [3.5, 1.5], [3.5, 4], [1.2, 4]] },
            { "points": [[3, 4.5], [6.5, 4.5], [6.5, 8.5], [3, 8.5]] },
        ],
    })
}

#[test]
fn the_block_search_keeps_to_the_limits() {
    let o = json!({
        "method": "Bishop", "searchMethod": "block", "iterations": 2000, "refinedIterations": 600,
        "blockActiveAngle": [45, 88], "blockPassiveAngle": [1, 60], "slices": 60,
    });
    let d = block_def(clay(35.0));
    // near 0 with steep end segments (issue #300), as without them otherwise
    assert!(critical(&analysed(&d, o.clone())).fos.unwrap() < 0.1);
    let held = analysed(
        &d,
        with(o, json!({ "maxEntryAngle": 60, "maxExitAngle": 45 })),
    );
    assert_held(&held, 60.0, 45.0);
    let f = critical(&held).fos.unwrap();
    assert!(f > 0.75 && f < 0.95, "{f}");
}

#[test]
fn block_end_angles_from_the_soil_stop_at_the_limits() {
    // φ = 30°: 60° and 30° without limits
    let d = block_def(soil(15.0, 30.0));
    let o = json!({ "searchMethod": "block", "iterations": 300, "refinedIterations": 60 });
    let [entry, exit] = ends(critical(&analysed(&d, o.clone())));
    close(entry, 60.0, 6);
    close(exit, 30.0, 6);
    let held = analysed(
        &d,
        with(o, json!({ "maxEntryAngle": 50, "maxExitAngle": 20 })),
    );
    let [entry, exit] = ends(critical(&held));
    close(entry, 50.0, 6);
    close(exit, 20.0, 6);
}

// ── With a tension crack ──────────────────────────────────────────

#[test]
fn a_crack_at_a_base_angle_cuts_first_and_the_limit_applies_below_it() {
    for (c, points) in [
        (Some(toe_circle()), json!(null)),
        (None, json!([[7, 10], [8, 4], [12, 0], [20, -2], [25, 0]])),
    ] {
        let run = |o| match c {
            Some(c) => circle(slope_def(soil(10.0, 30.0)), c, o),
            None => polyline(slope_def(soil(10.0, 30.0)), points.clone(), o),
        };
        assert_eq!(
            run(json!({ "maxEntryAngle": 60 })).rejection,
            Some(SurfaceRejection::EntryTooSteep)
        );
        let cut = run(json!({ "tensionCrackAngle": 60 }));
        assert!(cut.fos.is_some() && cut.crack.is_some());
        let both = run(json!({ "tensionCrackAngle": 60, "maxEntryAngle": 60 }));
        assert_eq!(both.fos, cut.fos);
    }
    // cut where it is still steeper than the limit
    let p = circle(
        slope_def(soil(10.0, 30.0)),
        toe_circle(),
        json!({ "tensionCrackAngle": 65, "maxEntryAngle": 60 }),
    );
    assert_eq!(p.rejection, Some(SurfaceRejection::EntryTooSteep));
}

#[test]
fn a_crack_depth_with_developed_strength_settles_before_the_limit_applies() {
    let o = json!({ "tensionCrackAuto": true, "tensionCrackStrength": "developed" });
    let run = |x| {
        circle(
            slope_def(soil(10.0, 30.0)),
            toe_circle(),
            with(o.clone(), x),
        )
    };
    let free = run(json!({}));
    let [entry, _] = ends(&free);
    assert!(free.crack.is_some() && entry < 68.0);
    assert_eq!(run(json!({ "maxEntryAngle": entry + 0.1 })).fos, free.fos);
    let held = run(json!({ "maxEntryAngle": entry - 0.1 }));
    assert_eq!(held.rejection, Some(SurfaceRejection::EntryTooSteep));
    assert_eq!((held.fos, held.converged), (None, Some(true)));
}

// ── No surface left ───────────────────────────────────────────────

#[test]
fn says_that_the_limits_left_no_surface() {
    let def: SlopeDefinition = serde_json::from_value(slope_def(soil(10.0, 30.0))).unwrap();
    let message = |o| {
        let patch: AnalysisOptionsPatch = serde_json::from_value(o).unwrap();
        run_analysis(&def, &patch, &mut RunCtx::default())
            .unwrap_err()
            .message
    };
    let m = message(json!({ "maxEntryAngle": 5 }));
    assert!(
        m.starts_with("No valid slip surface was found. ")
            && m.contains("steeper at the entry than allowed. Raise the largest entry angle (Options › Search)"),
        "{m}"
    );
}

// ── The warning ───────────────────────────────────────────────────

fn steep_message(def: Value, options: Value) -> Option<String> {
    let s = analysed(&def, options);
    critical(&s);
    analysis_warnings(&s, None)
        .unwrap()
        .into_iter()
        .find(|w| w.code == AnalysisWarningCode::SteepDrainedEnd)
        .map(|w| w.message)
}

fn on_circle(material: Value, [cx, cy, radius]: [f64; 3]) -> Value {
    with(
        slope_def(material),
        json!({ "customSearchPlanes": [{ "cx": cx, "cy": cy, "radius": radius }], "customPlanesOnly": true }),
    )
}

#[test]
fn warns_of_an_end_steeper_than_the_failure_angle() {
    // 82.3° > 60° at the entry and 36.9° > 30° at the exit
    let d = || on_circle(soil(10.0, 30.0), STEEP_EXIT);
    assert_eq!(
        steep_message(d(), json!({})).unwrap(),
        "The critical surface is steeper than the failure angle of the soil where drained strength governs: 82.3° at the entry (45° + φ′/2 = 60.0°) and 36.9° at the exit (45° − φ′/2 = 30.0°). The factor of safety may be wrong (SGI Vägledning 8, pp. 57–58). Set the largest entry and exit angles (Options › Search), or cut off the steep part at the crest with a tension crack (Options › Crack at base angle). On circles a limit can only raise the factor of safety: compare with the non-circular optimization."
    );
    // an end with a limit is the user's choice, whatever its value
    let m = steep_message(d(), json!({ "maxEntryAngle": 85 })).unwrap();
    assert!(
        !m.contains("at the entry") && m.contains("36.9° at the exit"),
        "{m}"
    );
    assert!(!m.contains("tension crack"), "{m}");
    let m = steep_message(d(), json!({ "maxExitAngle": 40 })).unwrap();
    assert!(
        m.contains("at the entry") && !m.contains("at the exit"),
        "{m}"
    );
    assert_eq!(
        steep_message(d(), json!({ "maxEntryAngle": 85, "maxExitAngle": 40 })),
        None
    );
}

#[test]
fn does_not_warn_at_the_failure_angle_itself() {
    // block surfaces with the default end angles, 60° and 30°
    let d = block_def(soil(15.0, 30.0));
    let o = json!({ "searchMethod": "block", "iterations": 300, "refinedIterations": 60 });
    assert_eq!(steep_message(d, o), None);
}

#[test]
fn does_not_warn_where_undrained_strength_governs() {
    assert_eq!(
        steep_message(on_circle(clay(60.0), STEEP_EXIT), json!({})),
        None
    );
    let combined = |su: f64| json!({ "kind": "mohr-coulomb", "unitWeight": 20, "cohesion": 10, "frictionAngle": 30, "cFactor": 1, "cohesionUndrained": su });
    // Each end by its own strength: a high undrained strength governs nowhere;
    // one of 8 kPa at the exit, but not at the steep entry, where the normal
    // stress is so low that the drained strength is lower still.
    let m = |su| steep_message(on_circle(combined(su), STEEP_EXIT), json!({})).unwrap();
    assert!(m(500.0).contains("at the entry") && m(500.0).contains("at the exit"));
    assert!(m(8.0).contains("at the entry") && !m(8.0).contains("at the exit"));
}

#[test]
fn the_friction_angle_is_the_one_of_the_analysis() {
    // tan 30°/1.25: 24.79°, 57.4° and 32.6°
    let m = steep_message(
        on_circle(soil(10.0, 30.0), STEEP_EXIT),
        json!({ "partialFactors": { "cu": 1.4, "cohesion": 1.25, "tanPhi": 1.25, "variableLoad": 1.3 } }),
    )
    .unwrap();
    assert!(
        m.contains("45° + φ′/2 = 57.4°") && m.contains("45° − φ′/2 = 32.6°"),
        "{m}"
    );
}

#[test]
fn a_crack_at_the_failure_angle_removes_the_warning_at_the_entry() {
    let d = on_circle(soil(10.0, 30.0), toe_circle());
    assert!(steep_message(d.clone(), json!({}))
        .unwrap()
        .contains("68.4° at the entry"));
    assert_eq!(steep_message(d, json!({ "tensionCrackAngle": 60 })), None);
}
