//! Ports of packages/engine/src/model/result-warnings.test.ts,
//! surface-slide.test.ts and shallow-surface-warning.test.ts ("is flagged
//! for Bishop after the non-circular optimisation" is in
//! deferred_optimise_unit.rs).
#![allow(clippy::disallowed_methods)]

mod common;
mod model_core_support;
mod solvers_support;

use cslope_engine::api::ctx::RunCtx;
#[cfg(feature = "rayon")]
use cslope_engine::api::{
    ctx::{Rayon, SliceRetention},
    run_analysis::run_analysis,
};
use cslope_engine::fem::analysis::analyze_fem;
use cslope_engine::fem::bound_adapt::{
    adaptive_bounds, AdaptiveBoundsOptions, AdaptiveBoundsResult,
};
use cslope_engine::fem::limit_common::StrengthRule;
use cslope_engine::fem::model::FeMaterialParameters;
use cslope_engine::model::build_slope::build_slope;
use cslope_engine::model::canonical::to_canonical_slope_definition;
use cslope_engine::model::geometry_ops::polygonize_regions_detailed;
use cslope_engine::model::result_warnings::{
    analysis_warnings, entry_inclination, shallow_cohesionless_message,
    steep_entry_tension_message, M_ALPHA_WARNING_LIMIT,
};
use cslope_engine::model::slope::{AnalysisOptionsPatch, SearchPlane, Slope};
use cslope_engine::model::solvers::{analyse_slope, evaluate_planes, solved_effective_normals};
use cslope_engine::model::surface_slide::{
    frictional_surface_slide, frictional_surface_slide_davis_b, surface_slide_message,
};
use cslope_engine::types::{
    default_analysis_options, AnalysisWarning, AnalysisWarningCode, Slice, SlopeDefinition,
    SurfaceRejection,
};
use model_core_support::{close, def};
use serde_json::{json, Value};
use solvers_support::run_verification;
use std::collections::BTreeMap;

fn mc(unit_weight: f64, cohesion: f64, friction_angle: f64) -> Value {
    json!({ "kind": "mohr-coulomb", "unitWeight": unit_weight, "cohesion": cohesion, "frictionAngle": friction_angle })
}

fn warnings(s: &Slope, normals: Option<&[f64]>) -> Vec<AnalysisWarning> {
    analysis_warnings(s, normals).unwrap()
}

fn codes(s: &Slope) -> Vec<AnalysisWarningCode> {
    warnings(s, None).into_iter().map(|w| w.code).collect()
}

// ── boundary end snapping ─────────────────────────────────────────

fn split(lines: &[Vec<[f64; 2]>]) -> cslope_engine::model::geometry_ops::RegionFacesResult {
    let ring = [
        [0.0, -10.0],
        [0.0, 10.0],
        [10.0, 10.0],
        [30.0, 0.0],
        [40.0, 0.0],
        [40.0, -10.0],
    ];
    let px: Vec<f64> = ring.iter().map(|p| p[0]).collect();
    let py: Vec<f64> = ring.iter().map(|p| p[1]).collect();
    polygonize_regions_detailed(&px, &py, lines).unwrap()
}

#[test]
fn puts_an_end_short_of_another_boundary_on_it() {
    // A layer across the slope and a vertical boundary stopping 2 cm above
    // it (tolerance 1e-3 × 40 m = 4 cm): three regions.
    let r = split(&[
        vec![[0.0, -3.0], [40.0, -5.0]],
        vec![[20.0, -4.0 + 0.02], [20.0, 5.0]],
    ]);
    assert!(r.dangling_boundaries.is_empty());
    assert_eq!(r.faces.len(), 3);
}

#[test]
fn closes_a_lens_drawn_with_a_small_gap() {
    let r = split(&[vec![
        [10.0, -2.0],
        [20.0, -6.0],
        [30.0, -2.0],
        [10.01, -2.0],
    ]]);
    assert!(r.dangling_boundaries.is_empty());
    assert_eq!(r.faces.len(), 2);
}

#[test]
fn reports_an_end_farther_away_than_the_tolerance_and_only_that_line() {
    let r = split(&[
        vec![[0.0, -3.0], [40.0, -5.0]],
        vec![[20.0, -4.0 + 0.5], [20.0, 5.0]],
    ]);
    assert_eq!(r.dangling_boundaries, vec![1]);
    assert_eq!(r.faces.len(), 2);
}

#[test]
fn does_not_report_a_boundary_that_runs_past_the_outline() {
    let r = split(&[vec![[-1.0, 2.0], [41.0, -3.0]]]);
    assert!(r.dangling_boundaries.is_empty());
    assert_eq!(r.faces.len(), 2);
}

// ── analysisWarnings on the critical surface ──────────────────────

const DEG: f64 = std::f64::consts::PI / 180.0;

/// A slope with analysed surfaces (TypeScript's stub: Bishop, no Janbu
/// correction, no dangling boundaries).
fn stub(planes: Vec<SearchPlane>) -> Slope {
    let mut s = Slope::new();
    s.update_analysis_options(&AnalysisOptionsPatch {
        method: Some(cslope_engine::types::AnalysisMethod::Bishop.into()),
        janbu_correction: Some(false),
        ..Default::default()
    })
    .unwrap();
    s.set_search_results(planes);
    s
}

fn plane(fos: Option<f64>, slices: Vec<Slice>) -> SearchPlane {
    SearchPlane {
        fos,
        slices: Some(slices),
        ..Default::default()
    }
}

fn slice(alpha_deg: f64, phi_deg: f64) -> Slice {
    Slice {
        alpha: alpha_deg * DEG,
        phi: phi_deg * DEG,
        ..Default::default()
    }
}

#[test]
fn counts_slices_with_negative_n_and_ignores_zero_within_rounding() {
    let slices = [0.0, 10.0, 20.0, 30.0].map(|a| slice(a, 30.0)).to_vec();
    let w = warnings(
        &stub(vec![plane(Some(1.5), slices)]),
        Some(&[-5.0, -1e-9, 40.0, 100.0]),
    );
    assert_eq!(
        w,
        vec![AnalysisWarning {
            code: AnalysisWarningCode::NegativeEffectiveNormal,
            message: "1 slice of the critical surface has negative effective normal force (N′ < 0) at the base.".into(),
            count: Some(1),
            boundary_index: None,
        }]
    );
}

#[test]
fn counts_slices_with_m_alpha_below_0_2() {
    // m_α = cos α + sin α tan φ / F, F = 1: at α = −50°, φ = 40°:
    // 0.643 − 0.766 × 0.839 = 0.000; at α = −40°: 0.226.
    let slices = [-50.0, -45.0, -40.0, 0.0, 30.0]
        .map(|a| slice(a, 40.0))
        .to_vec();
    let w = warnings(&stub(vec![plane(Some(1.0), slices)]), Some(&[1.0; 5]));
    assert_eq!(M_ALPHA_WARNING_LIMIT, 0.2);
    assert_eq!(
        w,
        vec![AnalysisWarning {
            code: AnalysisWarningCode::LowMAlpha,
            message: "2 slices of the critical surface have m_α below 0.2 (steep base); the factor of safety may be unreliable.".into(),
            count: Some(2),
            boundary_index: None,
        }]
    );
}

#[test]
fn uses_tan_phi_0_for_a_slice_where_the_undrained_strength_governs() {
    let s = Slice {
        undrained_governs: Some(true),
        ..slice(-50.0, 40.0)
    };
    assert!(warnings(&stub(vec![plane(Some(1.0), vec![s])]), Some(&[1.0])).is_empty());
}

#[test]
fn checks_only_the_critical_first_analysed_surface() {
    let s = stub(vec![
        plane(None, vec![slice(-50.0, 40.0)]),
        plane(Some(1.2), vec![slice(0.0, 30.0)]),
    ]);
    assert!(warnings(&s, Some(&[10.0])).is_empty());
}

#[test]
fn solves_n_itself_when_none_are_given() {
    // Strong over weak, the critical surface has tension at the base of
    // the slice below the crest (cohesive crust without a tension crack).
    let mut slope = build_slope(&def(json!({
        "coordinates": [[0, -10], [0, 10], [10, 10], [30, 0], [40, 0], [40, -10]],
        "materials": [{ "name": "Strong", "model": mc(18.0, 15.0, 30.0) }, { "name": "Weak", "model": mc(18.0, 2.0, 8.0) }],
        "materialBoundaries": [{ "coordinates": [[0, 3], [40, -1]], "materialName": "Weak" }],
        "regionAssignments": [{ "point": [1, 9], "materialName": "Strong" }, { "point": [1, -5], "materialName": "Weak" }],
    })))
    .unwrap();
    slope
        .update_analysis_options(
            &serde_json::from_value(
                json!({ "method": "Bishop", "iterations": 300, "refinedIterations": 100 }),
            )
            .unwrap(),
        )
        .unwrap();
    analyse_slope(&mut slope, &mut RunCtx::default()).unwrap();
    let crit = slope
        .search()
        .iter()
        .find(|p| p.fos.is_some())
        .unwrap()
        .clone();
    let normals = solved_effective_normals(
        &slope,
        &mut crit.slices.clone().unwrap(),
        crit.fos.unwrap(),
        crit.lff_array.as_deref(),
    )
    .unwrap();
    let negative = normals.iter().filter(|&&n| n < 0.0).count();
    assert!(negative > 0);
    let w = warnings(&slope, None)
        .into_iter()
        .find(|x| x.code == AnalysisWarningCode::NegativeEffectiveNormal)
        .unwrap();
    assert_eq!(w.count, Some(negative));
}

// ── Bishop on a non-circular surface ──────────────────────────────

/// V046: Fredlund and Krahn's (1977) composite surface along a weak seam.
fn v046() -> Value {
    let cases: Vec<Value> = common::verification_cases();
    cases.into_iter().find(|c| c["id"] == "V046a").unwrap()["definition"].clone()
}

/// The default axis (defaultAxisPoint), the published circle's centre and
/// other points above the sliding mass.
const AXES: [Option<[f64; 2]>; 6] = [
    None,
    Some([120.0, 90.0]),
    Some([100.0, 110.0]),
    Some([140.0, 100.0]),
    Some([110.0, 70.0]),
    Some([90.0, 120.0]),
];

fn with_axis(axis: Option<[f64; 2]>) -> Value {
    let mut d = v046();
    let points = d["customSurfaces"][0]["points"].clone();
    d["customSurfaces"] = match axis {
        Some(a) => json!([{ "points": points, "axis": a }]),
        None => json!([{ "points": points }]),
    };
    d
}

fn has_bishop_warning(s: &Slope) -> bool {
    codes(s).contains(&AnalysisWarningCode::BishopNonCircular)
}

#[test]
fn morgenstern_price_and_spencer_do_not_depend_on_the_moment_axis() {
    // Both satisfy moment and force equilibrium, so the factor is the same
    // about any point (Fredlund and Krahn 1977). Tight tolerance: the
    // invariance holds to the solver's convergence.
    for f in ["half-sine", "constant"] {
        let fos: Vec<f64> = AXES
            .iter()
            .map(|&a| {
                run_verification(
                    with_axis(a),
                    "Morgenstern-Price",
                    json!({ "intersliceFunction": f, "tolerance": 1e-5 }),
                )
                .0
                .unwrap()
            })
            .collect();
        let (lo, hi) = fos
            .iter()
            .fold((f64::INFINITY, f64::NEG_INFINITY), |(l, h), &x| {
                (l.min(x), h.max(x))
            });
        assert!(hi - lo < 1e-4, "{f}: {fos:?}");
    }
}

#[test]
fn bishop_depends_on_the_moment_axis_and_is_flagged() {
    // λ = 0 leaves horizontal force equilibrium unsatisfied, so the moment
    // factor moves with the axis (1.363 to 1.406 here).
    let runs: Vec<(Option<f64>, Slope)> = AXES
        .iter()
        .map(|&a| run_verification(with_axis(a), "Bishop", json!({})))
        .collect();
    let fos: Vec<f64> = runs.iter().map(|r| r.0.unwrap()).collect();
    let (lo, hi) = fos
        .iter()
        .fold((f64::INFINITY, f64::NEG_INFINITY), |(l, h), &x| {
            (l.min(x), h.max(x))
        });
    assert!(hi - lo > 0.02);
    for (_, slope) in &runs {
        let w: Vec<AnalysisWarning> = warnings(slope, None)
            .into_iter()
            .filter(|x| x.code == AnalysisWarningCode::BishopNonCircular)
            .collect();
        assert_eq!(w.len(), 1);
        assert!(w[0].message.contains("depends on the moment axis"));
        // The stronger text is for a surface from the optimisation.
        assert!(!w[0].message.contains("optimization"));
    }
}

#[test]
fn bishop_warning_not_given_for_morgenstern_price_on_the_polyline() {
    assert!(!has_bishop_warning(
        &run_verification(with_axis(None), "Morgenstern-Price", json!({})).1
    ));
}

#[test]
fn bishop_warning_not_given_for_bishop_on_a_circle() {
    let mut d = v046();
    d.as_object_mut().unwrap().remove("customSurfaces");
    d["customPlanesOnly"] = json!(false);
    // (circles only: a composite circle along the base is flagged too)
    let (_, slope) = run_verification(
        d,
        "Bishop",
        json!({ "iterations": 200, "refinedIterations": 0, "compositeSurfaces": false }),
    );
    assert!(slope
        .search()
        .iter()
        .find(|p| p.fos.is_some())
        .unwrap()
        .points
        .is_none());
    assert!(!has_bishop_warning(&slope));
}

// ── steep entry without complete equilibrium ──────────────────────

/// φ = 0 slope with a vertical upper face: the circle enters at about 82°
/// and Spencer finds no λ where moment and force equilibrium meet.
fn steep_def() -> Value {
    json!({
        "orientation": "ltr",
        "coordinates": [[0, -10.1434], [0, 12.3984], [13.0087, 12.3984], [38.2674, 0], [52.0491, 0], [52.0491, -10.1434]],
        "materials": [{ "name": "Upper", "model": mc(20.8894, 17.2195, 0.0) }],
        "customSearchPlanes": [{ "cx": 27.1581, "cy": 14.9465, "radius": 19.4513 }],
        "customPlanesOnly": true,
    })
}

fn find(s: &Slope, code: AnalysisWarningCode) -> Option<AnalysisWarning> {
    warnings(s, None).into_iter().find(|x| x.code == code)
}

#[test]
fn names_the_steep_entry_and_the_crack_angle_when_no_surface_solves() {
    let (fos, slope) = run_verification(
        steep_def(),
        "Morgenstern-Price",
        json!({ "intersliceFunction": "constant" }),
    );
    assert_eq!(fos, None);
    close(entry_inclination(&slope.search()[0]), 82.4, 0);
    let w = find(&slope, AnalysisWarningCode::SteepEntryNoEquilibrium).unwrap();
    assert!(
        w.message.contains("enters the slope at 82°"),
        "{}",
        w.message
    );
    assert!(w.message.contains("Crack at base angle"));
}

#[test]
fn solves_with_the_steep_part_cut_off_without_the_warning() {
    let (fos, slope) = run_verification(
        steep_def(),
        "Morgenstern-Price",
        json!({ "intersliceFunction": "constant", "tensionCrackAngle": 70 }),
    );
    let bishop = run_verification(steep_def(), "Bishop", json!({ "tensionCrackAngle": 70 }))
        .0
        .unwrap();
    // φ = 0: moment equilibrium alone fixes F, the same for every method.
    close(fos.unwrap(), bishop, 3);
    assert!(find(&slope, AnalysisWarningCode::SteepEntryNoEquilibrium).is_none());
}

#[test]
fn bishop_names_the_tension_at_the_steep_entry_instead() {
    let (fos, slope) = run_verification(steep_def(), "Bishop", json!({}));
    assert!(!codes(&slope).contains(&AnalysisWarningCode::SteepEntryNoEquilibrium));
    let w = find(&slope, AnalysisWarningCode::SteepEntryTension).unwrap();
    assert!(w.message.contains("enters the slope at 82°"));
    assert!(w.message.contains("tension"));
    assert!(w.message.contains("Crack at base angle"));
    assert!(w.count.unwrap() > 0);
    // Without the slices that hold by tension the factor is lower here.
    let (cut, cut_slope) =
        run_verification(steep_def(), "Bishop", json!({ "tensionCrackAngle": 70 }));
    assert!(cut.unwrap() < fos.unwrap());
    assert!(!codes(&cut_slope).contains(&AnalysisWarningCode::SteepEntryTension));
}

#[test]
fn names_the_steep_entry_for_janbu_and_a_converged_morgenstern_price_too() {
    let mut cphi = steep_def();
    cphi["materials"] = json!([{ "name": "U", "model": mc(20.0, 15.0, 25.0) }]);
    for (method, o) in [
        ("Janbu", json!({})),
        (
            "Morgenstern-Price",
            json!({ "intersliceFunction": "half-sine" }),
        ),
    ] {
        let (fos, slope) = run_verification(cphi.clone(), method, o);
        assert!(fos.is_some());
        assert!(
            codes(&slope).contains(&AnalysisWarningCode::SteepEntryTension),
            "{method}"
        );
    }
}

// ── surface-slide.test.ts ─────────────────────────────────────────

/// A 2:1 slope 10 m high (β = 26.57°).
fn slide_slope(c: f64, phi: f64, extra: Value) -> Slope {
    let mut d = json!({
        "coordinates": [[0, 0], [0, 15], [10, 15], [30, 5], [45, 5], [45, 0]],
        "materials": [{ "name": "Fill", "model": { "kind": "mohr-coulomb", "unitWeight": 20, "cohesion": c, "frictionAngle": phi } }],
        "materialBoundaries": [],
        "regionAssignments": [{ "point": [1, 1], "materialName": "Fill" }],
    });
    for (k, v) in extra.as_object().unwrap() {
        d[k] = v.clone();
    }
    let d: SlopeDefinition = serde_json::from_value(d).unwrap();
    build_slope(&to_canonical_slope_definition(&d, None).unwrap()).unwrap()
}

fn slide(s: &Slope) -> Option<cslope_engine::model::surface_slide::SurfaceSlide> {
    frictional_surface_slide(s, false).unwrap()
}

#[test]
fn gives_tan_phi_over_tan_beta_on_the_face_of_a_cohesionless_slope() {
    let s = slide(&slide_slope(0.0, 30.0, json!({}))).unwrap();
    close(
        s.factor_of_safety,
        (std::f64::consts::PI / 6.0).tan() * 2.0,
        6,
    );
    close(
        s.inclination,
        0.5f64.atan() * 180.0 / std::f64::consts::PI,
        6,
    );
    assert_eq!([s.x1, s.y1, s.x2, s.y2], [10.0, 15.0, 30.0, 5.0]);
}

#[test]
fn reports_a_right_to_left_models_face_in_its_own_coordinates() {
    let d: SlopeDefinition = serde_json::from_value(json!({
        "coordinates": [[0, 0], [0, 5], [15, 5], [35, 15], [45, 15], [45, 0]],
        "materials": [{ "name": "Fill", "model": { "kind": "mohr-coulomb", "unitWeight": 20, "cohesion": 0, "frictionAngle": 30 } }],
        "materialBoundaries": [],
        "regionAssignments": [{ "point": [1, 1], "materialName": "Fill" }],
        "orientation": "rtl",
    }))
    .unwrap();
    let s =
        slide(&build_slope(&to_canonical_slope_definition(&d, None).unwrap()).unwrap()).unwrap();
    let r9 = |v: f64| (v * 1e9).round() / 1e9;
    assert_eq!(
        [r9(s.x1), r9(s.y1), r9(s.x2), r9(s.y2)],
        [35.0, 15.0, 15.0, 5.0]
    );
    close(s.factor_of_safety, 1.1547, 4);
}

#[test]
fn skips_near_vertical_steps() {
    let d: SlopeDefinition = serde_json::from_value(json!({
        "coordinates": [[0, 0], [0, 15], [10, 15], [10.001, 5], [45, 5], [45, 0]],
        "materials": [{ "name": "Fill", "model": { "kind": "mohr-coulomb", "unitWeight": 20, "cohesion": 0, "frictionAngle": 30 } }],
        "materialBoundaries": [],
        "regionAssignments": [{ "point": [1, 1], "materialName": "Fill" }],
    }))
    .unwrap();
    assert!(
        slide(&build_slope(&to_canonical_slope_definition(&d, None).unwrap()).unwrap()).is_none()
    );
}

#[test]
fn ignores_a_face_with_cohesion() {
    assert!(slide(&slide_slope(5.0, 30.0, json!({}))).is_none());
}

#[test]
fn checks_a_face_above_the_water_table_only() {
    // the water table along the face: the factor depends on the flow
    assert!(slide(&slide_slope(0.0, 30.0, json!({ "waterTable": { "mode": "custom", "value": [[0, 15], [10, 15], [30, 5], [45, 5]] } }))).is_none());
    // below the toe: the face is dry
    close(
        slide(&slide_slope(
            0.0,
            30.0,
            json!({ "waterTable": { "mode": "custom", "value": [[0, 3], [45, 3]] } }),
        ))
        .unwrap()
        .factor_of_safety,
        1.1547,
        4,
    );
    // level water over the ground: clipped to it, as seepage out of the face
    assert!(slide(&slide_slope(
        0.0,
        30.0,
        json!({ "waterTable": { "mode": "custom", "value": [[0, 20], [45, 20]] } })
    ))
    .is_none());
}

#[test]
fn skips_a_face_that_reinforcement_reaches() {
    let s = slide_slope(
        0.0,
        30.0,
        json!({ "reinforcements": [{ "x1": 20, "y1": 10, "x2": 5, "y2": 10, "tensileCapacity": 100 }] }),
    );
    assert!(slide(&s).is_none());
}

#[test]
fn is_a_warning_of_the_limit_equilibrium_analysis_when_below_the_critical_surfaces_factor() {
    // a deep circle in a 2:1 slope with c′ = 0: its factor is above the face's tan φ′/tan β
    let circle = json!({ "customSearchPlanes": [{ "cx": 25, "cy": 30, "radius": 25 }], "customPlanesOnly": true });
    let mut s = slide_slope(0.0, 30.0, circle.clone());
    let f = analyse_slope(&mut s, &mut RunCtx::default())
        .unwrap()
        .unwrap();
    assert!(f > 1.1548);
    let w = find(&s, AnalysisWarningCode::FrictionalSurfaceSlide).unwrap();
    assert!(
        w.message.contains("F = tan φ′/tan β = 1.155"),
        "{}",
        w.message
    );
    // with cohesion there is none
    let mut t = slide_slope(10.0, 30.0, circle);
    analyse_slope(&mut t, &mut RunCtx::default()).unwrap();
    assert!(find(&t, AnalysisWarningCode::FrictionalSurfaceSlide).is_none());
}

#[test]
fn names_the_friction_angle_on_characteristic_values_without_design() {
    let s = slide(&slide_slope(0.0, 30.0, json!({}))).unwrap();
    assert!(!s.design);
    let m = surface_slide_message(&s, 1.3);
    assert!(
        m.contains("in Fill (c′ = 0, φ′ = 30.0°) is inclined at 26.6°"),
        "{m}"
    );
    assert!(!m.contains("design"), "{m}");
}

#[test]
fn names_the_design_friction_angle_when_partial_factors_apply() {
    let mut slope = slide_slope(0.0, 30.0, json!({}));
    let o: AnalysisOptionsPatch = serde_json::from_value(
        json!({ "partialFactors": { "cu": 1.5, "cohesion": 1.25, "tanPhi": 1.25, "variableLoad": 1 } }),
    )
    .unwrap();
    slope.update_analysis_options(&o).unwrap();
    let s = slide(&slope).unwrap();
    assert!(s.design);
    // tan φ′d = tan 30° / 1.25
    let m = surface_slide_message(&s, 1.3);
    assert!(
        m.contains("in Fill (c′ = 0, design φ′ = 24.8°) is inclined at 26.6°"),
        "{m}"
    );
    assert!(m.contains("F = tan φ′/tan β = 0.924"), "{m}");
}

// ── shallow-surface-warning.test.ts ───────────────────────────────

/// A road bank of cohesionless fill (45° edges) on clay beside a 1:2 cut:
/// the search finds a thin slide in the bank's edge before the cut's slip
/// surface.
fn bank_run(min_failure_dist: f64) -> (f64, Slope) {
    let d: SlopeDefinition = serde_json::from_value(json!({
        "orientation": "ltr",
        "coordinates": [[0, -10], [0, 0], [2, 0], [2.4, 0.4], [6.6, 0.4], [7, 0], [8, 0], [12, -2], [20, -2], [20, -10]],
        "materials": [
            { "name": "fill", "model": { "kind": "mohr-coulomb", "unitWeight": 20, "cohesion": 0, "frictionAngle": 32 } },
            { "name": "clay", "model": { "kind": "undrained", "unitWeight": 17, "undrainedShearStrength": 18 } },
        ],
        "materialBoundaries": [{ "coordinates": [[1.95, 0], [7.05, 0]], "materialName": "" }],
        "regionAssignments": [{ "point": [4, 0.2], "materialName": "fill" }, { "point": [10, -6], "materialName": "clay" }],
        "udls": [{ "magnitude": 15, "x1": 2.4, "x2": 6.6 }],
    }))
    .unwrap();
    let mut s = build_slope(&to_canonical_slope_definition(&d, None).unwrap()).unwrap();
    s.update_analysis_options(&AnalysisOptionsPatch::from(&default_analysis_options()))
        .unwrap();
    s.update_analysis_options(
        &serde_json::from_value(json!({
            "method": "Morgenstern-Price", "slices": 30, "iterations": 600, "refinedIterations": 300,
            "minFailureDist": min_failure_dist, "minSlipArea": 0,
        }))
        .unwrap(),
    )
    .unwrap();
    let f = analyse_slope(&mut s, &mut RunCtx::default())
        .unwrap()
        .unwrap();
    (f, s)
}

#[test]
fn a_thin_slide_in_a_cohesionless_banks_edge_is_named_and_not_once_a_minimum_distance_skips_it() {
    let (thin_f, thin) = bank_run(0.0);
    let w = find(&thin, AnalysisWarningCode::ShallowCohesionlessSurface).unwrap();
    assert!(w.message.contains("shallow slide"), "{}", w.message);
    assert!(
        w.message.contains("cohesionless soil (fill)"),
        "{}",
        w.message
    );
    let (deep_f, deep) = bank_run(2.0);
    assert!(deep_f > thin_f);
    assert!(find(&deep, AnalysisWarningCode::ShallowCohesionlessSurface).is_none());
}

fn shallow_slice(h: f64, c: f64, phi: f64, cu: f64) -> Slice {
    Slice {
        y_top: h,
        y_bottom: 0.0,
        base_length: 1.0,
        cohesion: c,
        cohesion_undrained: cu,
        friction_angle: phi,
        base_material: None,
        ..Default::default()
    }
}

#[test]
fn needs_both_a_shallow_surface_and_most_of_its_base_in_cohesionless_soil() {
    let m = |slices: &[Slice], relief: f64| shallow_cohesionless_message(slices, &[], 0.7, relief);
    let s = |h: f64, c: f64, phi: f64| shallow_slice(h, c, phi, 0.0);
    assert!(m(&[s(0.5, 0.0, 30.0), s(0.6, 0.0, 30.0)], 3.0)
        .unwrap()
        .contains("on average 0.55 m and at most 0.60 m"));
    assert!(m(&[s(1.5, 0.0, 30.0)], 3.0).is_none()); // deeper than 1 m
    assert!(m(&[s(1.5, 0.0, 30.0)], 20.0).unwrap().contains("shallow")); // a tenth of a 20 m relief: 2 m
                                                                         // a long thin surface with one deeper slice: by its mean depth
    let mut long = vec![s(0.3, 0.0, 30.0); 9];
    long.push(s(1.2, 0.0, 30.0));
    assert!(m(&long, 3.0).unwrap().contains("at most 1.20 m"));
    assert!(m(&[s(0.5, 10.0, 0.0), s(0.5, 0.0, 30.0)], 3.0)
        .unwrap()
        .contains("50 %"));
    assert!(m(
        &[s(0.5, 10.0, 0.0), s(0.5, 10.0, 0.0), s(0.5, 0.0, 30.0)],
        3.0
    )
    .is_none());
    // combined clay (c′ = 0 with an undrained strength) is not cohesionless
    assert!(m(
        &[
            shallow_slice(0.5, 0.0, 30.0, 15.0),
            shallow_slice(0.5, 0.0, 30.0, 15.0)
        ],
        3.0
    )
    .is_none());
}

// ── critical surface on the edge of the search limits ─────────────

/// A 2:1 slope 10 m high, crest at x = 20, toe at x = 40, in a c′–φ′ soil
/// (a synthetic example), with the given search limits.
fn edge_def(orientation: &str, limits: [f64; 4]) -> Value {
    let mut coordinates = vec![
        [0.0, 0.0],
        [0.0, 15.0],
        [20.0, 15.0],
        [40.0, 5.0],
        [60.0, 5.0],
        [60.0, 0.0],
    ];
    let mut limits = limits;
    if orientation == "rtl" {
        // the same slope mirrored about x = 30, sliding to the left
        for p in &mut coordinates {
            p[0] = 60.0 - p[0];
        }
        coordinates.reverse();
        limits = [
            60.0 - limits[1],
            60.0 - limits[0],
            60.0 - limits[3],
            60.0 - limits[2],
        ];
    }
    json!({
        "orientation": orientation,
        "coordinates": coordinates,
        "materials": [{ "name": "Clay", "model": mc(19.0, 8.0, 28.0) }],
        "materialBoundaries": [],
        "regionAssignments": [{ "point": [30.0, 1.0], "materialName": "Clay" }],
        "analysisLimits": {
            "entryLeftX": limits[0], "entryRightX": limits[1],
            "exitLeftX": limits[2], "exitRightX": limits[3],
        },
    })
}

fn edge_warning(def: Value) -> Option<AnalysisWarning> {
    let (fos, slope) = run_verification(def, "Bishop", json!({}));
    assert!(fos.is_some());
    find(&slope, AnalysisWarningCode::SearchEdge)
}

#[test]
fn warns_when_the_critical_circle_exits_at_the_end_of_its_range() {
    // The toe circle exits at the toe (x = 40); the exit range starts 2 m
    // beyond it, so the best circle exits at the range's upslope end.
    let w = edge_warning(edge_def("ltr", [5.0, 19.0, 42.0, 55.0])).expect("a warning");
    assert_eq!(
        w.message,
        "The critical surface lies on the edge of the search limits (exit at the left end of its range); the minimum may lie outside. Widen the search limits."
    );
    assert_eq!(w.count, None);
    // The same model sliding to the left: the end is on the right.
    let w = edge_warning(edge_def("rtl", [5.0, 19.0, 42.0, 55.0])).expect("a warning");
    assert!(
        w.message.contains("(exit at the right end of its range)"),
        "{}",
        w.message
    );
}

#[test]
fn no_edge_warning_with_wide_limits_or_at_physical_ends() {
    // Limits around the critical circle: it lies inside both ranges.
    assert_eq!(edge_warning(edge_def("ltr", [2.0, 19.0, 30.0, 55.0])), None);
    // The whole ground (the model's edges), and a range ending at the toe:
    // a vertex of the ground, where the critical circle often lies.
    assert_eq!(edge_warning(edge_def("ltr", [0.0, 20.0, 20.0, 60.0])), None);
    assert_eq!(edge_warning(edge_def("ltr", [2.0, 19.0, 40.0, 55.0])), None);
    // An exit fixed at one point is not widened.
    assert_eq!(edge_warning(edge_def("ltr", [2.0, 19.0, 42.0, 42.0])), None);
    // No limits: the search covers the whole ground.
    let mut d = edge_def("ltr", [0.0; 4]);
    d.as_object_mut().unwrap().remove("analysisLimits");
    assert_eq!(edge_warning(d), None);
}

#[test]
fn no_edge_warning_for_custom_surfaces() {
    let mut d = edge_def("ltr", [5.0, 19.0, 42.0, 55.0]);
    // a circle exiting at x = 42, analysed alone
    d["customSearchPlanes"] = json!([{ "cx": 41.0, "cy": 30.0, "radius": 25.02 }]);
    d["customPlanesOnly"] = json!(true);
    let (fos, slope) = run_verification(d, "Bishop", json!({}));
    assert!(fos.is_some());
    assert!(find(&slope, AnalysisWarningCode::SearchEdge).is_none());
}

#[test]
fn warns_when_a_block_surface_is_on_the_edge_of_its_angle_range() {
    let mut d = edge_def("ltr", [0.0, 20.0, 20.0, 60.0]);
    d["blockSearchObjects"] =
        json!([{ "points": [[12.0, 6.0], [24.0, 6.0]] }, { "points": [[30.0, 6.0], [38.0, 5.5]] }]);
    let block = |o: Value| {
        let (fos, slope) = run_verification(d.clone(), "Bishop", o);
        assert!(fos.is_some());
        find(&slope, AnalysisWarningCode::SearchEdge).map(|w| w.message)
    };
    // The Rankine active angle is 45° + 28°/2 = 59°: a range of 30–35°
    // holds the best upslope end at 35°.
    let narrow = block(json!({ "searchMethod": "block", "blockActiveAngle": [30, 35] })).unwrap();
    assert!(
        narrow.contains("upslope end angle at the upper end of its range")
            && narrow.contains("Widen the end angle ranges"),
        "{narrow}"
    );
    let wide = block(json!({ "searchMethod": "block", "blockActiveAngle": [30, 80] }));
    assert!(!wide.is_some_and(|w| w.contains("angle")));
}

// ── model-edge ─────────────────────────────────────────────────

/// A clay slope (φ = 0) whose crest is `crest` m wide: the deep critical
/// circle reaches back to the model's edge when the crest is narrow.
fn narrow_def(orientation: &str, crest: f64) -> Value {
    let w = crest + 40.0;
    let mut coordinates = vec![
        [0.0, 0.0],
        [0.0, 20.0],
        [crest, 20.0],
        [crest + 20.0, 10.0],
        [w, 10.0],
        [w, 0.0],
    ];
    if orientation == "rtl" {
        for p in &mut coordinates {
            p[0] = w - p[0];
        }
        coordinates.reverse();
    }
    json!({
        "orientation": orientation,
        "coordinates": coordinates,
        "materials": [{ "name": "Clay", "model": { "kind": "undrained", "unitWeight": 17.0, "undrainedShearStrength": 30.0 } }],
        "materialBoundaries": [],
    })
}

fn model_edge(def: Value) -> Option<String> {
    let (fos, slope) = run_verification(def, "Bishop", json!({}));
    assert!(fos.is_some());
    find(&slope, AnalysisWarningCode::ModelEdge).map(|w| w.message)
}

#[test]
fn warns_when_the_critical_surface_enters_at_the_models_edge() {
    assert_eq!(
        model_edge(narrow_def("ltr", 15.0)).as_deref(),
        Some("The critical surface enters at the left edge of the model, where the ground ends; a wider model may have a lower factor of safety. Extend the model to the left and run again.")
    );
    // the same slope sliding to the left: the edge is the right one
    let m = model_edge(narrow_def("rtl", 15.0)).expect("a warning");
    assert!(
        m.contains("enters at the right edge")
            && m.ends_with("Extend the model to the right and run again."),
        "{m}"
    );
    // (the search limits cannot be widened there: no search-edge warning)
    let (_, slope) = run_verification(narrow_def("ltr", 15.0), "Bishop", json!({}));
    assert!(find(&slope, AnalysisWarningCode::SearchEdge).is_none());
}

#[test]
fn no_model_edge_warning_in_a_model_wide_enough_or_for_custom_surfaces() {
    assert_eq!(model_edge(narrow_def("ltr", 60.0)), None);
    // a circle from the edge, analysed alone
    let mut d = narrow_def("ltr", 15.0);
    d["customSearchPlanes"] = json!([{ "cx": 25.84, "cy": 26.69, "radius": 26.69 }]);
    d["customPlanesOnly"] = json!(true);
    assert_eq!(model_edge(d), None);
}

#[test]
fn the_slide_message_shows_the_decimals_that_tell_the_factors_apart() {
    let s = slide(&slide_slope(0.0, 30.0, json!({}))).unwrap();
    // tan 30° / tan β = 1.1547; an analysis at 1.1548 reads the same at three decimals
    let m = surface_slide_message(&s, 1.1548);
    assert!(m.contains("= 1.1547, below 1.1548."), "{m}");
    let m = surface_slide_message(&s, 1.3);
    assert!(m.contains("= 1.155, below 1.300."), "{m}");
}

#[test]
fn the_slide_factor_with_davis_bs_strength_is_the_reduction_that_brings_the_face_to_failure() {
    let of = |phi: f64, psi: f64| {
        frictional_surface_slide_davis_b(&slide_slope(0.0, phi, json!({})), false, &|name| {
            assert_eq!(name, "Fill");
            psi
        })
        .unwrap()
        .unwrap()
    };
    let (tan_phi, tan_beta) = (30f64.to_radians().tan(), 0.5);
    // by hand without dilation: tan φ′/√(F² + tan²φ′) = tan β
    let s = of(30.0, 0.0);
    close(
        s.factor_of_safety,
        ((tan_phi / tan_beta).powi(2) - tan_phi * tan_phi).sqrt(),
        12,
    );
    assert_eq!(
        s.friction_angle,
        slide(&slide_slope(0.0, 30.0, json!({})))
            .unwrap()
            .friction_angle
    );
    // with dilation the divisor of the finite element analysis is tan φ′/tan β there
    for psi in [-5.0, 1.0, 8.0, 15.0, 29.0] {
        let f = of(30.0, psi).factor_of_safety;
        let q = cslope_engine::fem::davis_b(f, 30f64.to_radians(), f64::to_radians(psi));
        close(tan_phi / q, tan_beta, 12);
    }
    // ψ = φ′, and a larger one, which the analysis takes as φ′: associated flow
    close(of(30.0, 30.0).factor_of_safety, tan_phi / tan_beta, 12);
    close(of(30.0, 40.0).factor_of_safety, tan_phi / tan_beta, 12);
    let m = surface_slide_message(&s, 1.3);
    assert!(
        m.contains(
            "has F = 1.000 with Davis B's reduced strength (dilation angle 0°), below 1.300."
        ),
        "{m}"
    );
    // a face of 45° or steeper without dilation: stable at no reduction
    let steep = slide_slope(
        0.0,
        50.0,
        json!({ "coordinates": [[0, 0], [0, 15], [10, 15], [20, 5], [45, 5], [45, 0]] }),
    );
    let s = frictional_surface_slide_davis_b(&steep, false, &|_| 0.0).unwrap();
    assert_eq!(s.unwrap().factor_of_safety, 0.0);
}

#[test]
fn the_bounds_with_davis_bs_strength_are_compared_with_the_slide_of_that_strength() {
    let d = json!({
        "coordinates": [[0, 0], [0, 12], [12, 12], [16.8, 8], [30.8, 8], [30.8, 0]],
        "materials": [
            { "name": "Sand", "model": { "kind": "mohr-coulomb", "unitWeight": 20, "cohesion": 0, "frictionAngle": 35.52 } },
            { "name": "Clay", "model": { "kind": "undrained", "unitWeight": 17, "undrainedShearStrength": 23.32 } },
        ],
        "materialBoundaries": [{ "coordinates": [[0, 8], [16.8, 8]], "materialName": "" }],
        "regionAssignments": [
            { "point": [1, 10], "materialName": "Sand" },
            { "point": [1, 4], "materialName": "Clay" },
        ],
    });
    let d: SlopeDefinition = serde_json::from_value(d).unwrap();
    let slope = build_slope(&to_canonical_slope_definition(&d, None).unwrap()).unwrap();
    let a = 35.52f64.to_radians().tan() * 4.8 / 4.0;
    let run = |rule: StrengthRule, psi: f64| {
        let mut o = AdaptiveBoundsOptions {
            levels: Some(0.0),
            ..Default::default()
        };
        o.bounds.strength_rule = Some(rule);
        o.bounds.model.element_size = Some(1.5);
        o.bounds.model.material_parameters = Some(BTreeMap::from([(
            "*".to_string(),
            FeMaterialParameters {
                dilation_angle: Some(psi),
                ..Default::default()
            },
        )]));
        adaptive_bounds(&slope, &o, &mut RunCtx::default()).unwrap()
    };
    let warning = |r: &AdaptiveBoundsResult| {
        r.warnings
            .iter()
            .find(|w| w.contains("a shallow slide"))
            .cloned()
    };
    // the bound lies between the slide's factors with and without the reduction
    let r = run(StrengthRule::DavisB, 0.0);
    assert!(r.upper < a && r.upper > 0.473, "{} {}", r.upper, r.lower);
    let w = warning(&r).expect("a warning");
    assert!(
        w.contains("F = 0.473 with Davis B's reduced strength (dilation angle 0°)"),
        "{w}"
    );
    let r = run(StrengthRule::DavisB, 10.0);
    let w = warning(&r).expect("a warning");
    assert!(
        w.contains("with Davis B's reduced strength (dilation angle 10°)"),
        "{w}"
    );
    // without the reduction the message is that of the face
    let r = run(StrengthRule::Associated, 0.0);
    if let Some(w) = warning(&r) {
        assert!(w.contains("F = tan φ′/tan β = 0.857"), "{w}");
    }
}

#[test]
fn the_strength_reduction_with_davis_b_is_compared_with_the_slide_of_that_strength() {
    // c′ = 0 below a face at 26.6°: F of the slide is 1.155, with Davis B's
    // strength and no dilation 1.000
    let slope = slide_slope(0.0, 30.0, json!({}));
    let run = |rule: &str, psi: f64| {
        let o = serde_json::from_value(json!({
            "flowRule": rule, "elementSize": 2.5,
            "materialParameters": { "*": { "dilationAngle": psi } },
        }));
        let r = analyze_fem(&slope, &o.unwrap(), &mut RunCtx::default()).unwrap();
        let w = r.warnings.iter().find(|w| w.contains("a shallow slide"));
        (r.factor_of_safety, w.cloned())
    };
    let (f, w) = run("davis-b", 0.0);
    assert!(
        f > 1.0 && f < 1.155,
        "{f}: the case the comparison without the reduction misses"
    );
    let w = w.expect("a warning");
    assert!(
        w.contains("F = 1.000 with Davis B's reduced strength (dilation angle 0°)"),
        "{w}"
    );
    let (f, w) = run("davis-b", 10.0);
    let w = w.unwrap_or_else(|| panic!("a warning at F = {f}"));
    assert!(w.contains("(dilation angle 10°)"), "{w}");
    // associated flow: the face's own factor
    let (f, w) = run("associated", 0.0);
    let w = w.unwrap_or_else(|| panic!("a warning at F = {f}"));
    assert!(w.contains("F = tan φ′/tan β = 1.155"), "{w}");
}

#[test]
fn the_steep_entry_message_counts_its_slices_in_words_that_agree() {
    let (_, slope) = run_verification(steep_def(), "Bishop", json!({}));
    let crit = slope.search().iter().find(|p| p.fos.is_some()).unwrap();
    let one = steep_entry_tension_message(&slope, crit, 1).unwrap();
    assert!(
        one.contains("and a slice on its steep part relies on tension"),
        "{one}"
    );
    let three = steep_entry_tension_message(&slope, crit, 3).unwrap();
    assert!(
        three.contains("and 3 slices on its steep part rely on tension"),
        "{three}"
    );
}

// ── local-surface ──────────────────────────────────────────────

fn loaded_def(orientation: &str) -> Value {
    let mut coordinates = vec![
        [0.0, 0.0],
        [0.0, 12.0],
        [15.0, 12.0],
        [35.0, 4.0],
        [55.0, 4.0],
        [55.0, 0.0],
    ];
    if orientation == "rtl" {
        for p in &mut coordinates {
            p[0] = 55.0 - p[0];
        }
        coordinates.reverse();
    }
    json!({
        "orientation": orientation,
        "coordinates": coordinates,
        "materials": [{ "name": "Soil", "model": mc(18.0, 5.0, 28.0) }],
        "materialBoundaries": [],
    })
}

#[test]
fn warns_when_the_critical_surface_is_a_local_one_under_a_line_load() {
    let mut d = loaded_def("ltr");
    d["lineLoads"] = json!([{ "magnitude": 50.0, "x": 8.0 }]);
    let (fos, slope) = run_verification(d.clone(), "Morgenstern-Price", json!({}));
    assert!(fos.unwrap() < 1.0);
    let w = find(&slope, AnalysisWarningCode::LocalSurface).expect("a warning");
    assert!(
        w.message.starts_with("The critical surface is only 0.")
            && w.message.contains(" m from entry to exit: a local failure"),
        "{}",
        w.message
    );
    // with a minimum depth the slope's surface is critical: no warning
    let (fos, slope) = run_verification(d, "Morgenstern-Price", json!({ "minSlipDepth": 1 }));
    assert!(fos.unwrap() > 1.5);
    assert!(find(&slope, AnalysisWarningCode::LocalSurface).is_none());
    // nor without the load
    let (_, slope) = run_verification(loaded_def("ltr"), "Morgenstern-Price", json!({}));
    assert!(find(&slope, AnalysisWarningCode::LocalSurface).is_none());
}

// ── outline-crosses-itself ─────────────────────────────────────

#[test]
fn warns_when_the_outline_crosses_itself_where_the_user_drew_it() {
    // the crest's two points in the wrong order
    let def = |orientation: &str, swap: bool| {
        let mut d = loaded_def(orientation);
        let ring = d["coordinates"].as_array_mut().unwrap();
        if swap {
            let (i, j) = if orientation == "rtl" { (3, 4) } else { (1, 2) };
            ring.swap(i, j);
        }
        d
    };
    for (orientation, at) in [("ltr", "(11.667, 9.333)"), ("rtl", "(43.333, 9.333)")] {
        let (fos, slope) = run_verification(def(orientation, true), "Bishop", json!({}));
        assert!(fos.is_some());
        let w = warnings(&slope, None);
        assert_eq!(w[0].code, AnalysisWarningCode::OutlineCrossesItself);
        assert_eq!(
            w[0].message,
            format!("The exterior boundary crosses itself near {at}: the ground surface and the regions are not what its points show, and the factor of safety is not reliable. Check the order and the position of its points.")
        );
        let (_, slope) = run_verification(def(orientation, false), "Bishop", json!({}));
        assert!(find(&slope, AnalysisWarningCode::OutlineCrossesItself).is_none());
        // with a material boundary the split stops the analysis: its error says why
        let mut d = def(orientation, true);
        d["materialBoundaries"] = json!([{ "coordinates": [[0, 6], [55, 6]] }]);
        let d: SlopeDefinition = serde_json::from_value(d).unwrap();
        let canonical = to_canonical_slope_definition(&d, None).unwrap();
        assert_eq!(
            build_slope(&canonical).err().unwrap().message,
            format!("The exterior boundary crosses itself near {at}, so the material boundaries could not be split into regions. Check the order and the position of its points.")
        );
    }
}

// ── lower-bishop-factor ───────────────────────────────────────────

/// A 10 m high slope of one soil at `angle`°, 10 m of soil below the toe.
fn face_def(orientation: &str, angle: f64, model: Value) -> Value {
    let run = 10.0 / (angle * DEG).tan();
    let mut coordinates = vec![
        [-30.0, -10.0],
        [-30.0, 10.0],
        [0.0, 10.0],
        [run, 0.0],
        [run + 30.0, 0.0],
        [run + 30.0, -10.0],
    ];
    if orientation == "rtl" {
        // mirrored about x = 0, sliding to the left
        coordinates.iter_mut().for_each(|p| p[0] = -p[0]);
        coordinates.reverse();
    }
    json!({
        "orientation": orientation,
        "coordinates": coordinates,
        "materials": [{ "name": "Soil", "model": model }],
    })
}

fn clay(cu: f64) -> Value {
    json!({ "kind": "undrained", "unitWeight": 18, "undrainedShearStrength": cu })
}

/// The analysis with the options of a new project in the app.
fn as_in_the_app(def: Value, method: &str, extra: Value) -> (f64, Slope) {
    let mut o = json!({ "slices": 30, "iterations": 1000, "refinedIterations": 500, "tolerance": 0.001, "compositeSurfaces": true });
    for (k, v) in extra.as_object().unwrap() {
        o[k] = v.clone();
    }
    let (fos, slope) = run_verification(def, method, o);
    (fos.expect("a valid surface"), slope)
}

fn lower_bishop(s: &Slope) -> Option<String> {
    find(s, AnalysisWarningCode::LowerBishopFactor).map(|w| w.message)
}

/// The numbers after "F = " and "below the reported " of the message.
fn factors(m: &str) -> [f64; 2] {
    ["F = ", "below the reported "].map(|before| {
        let rest = m.split(before).nth(1).unwrap();
        let number = rest.split(' ').next().unwrap();
        number.trim_end_matches('.').parse().unwrap()
    })
}

#[test]
fn warns_when_a_circle_left_out_has_a_lower_bishop_factor() {
    for (orientation, ends) in [
        ("ltr", "from (-7.642, 10) to (5.67, 0.18)"),
        ("rtl", "from (7.642, 10) to (-5.67, 0.18)"),
    ] {
        let def = face_def(orientation, 60.0, clay(40.0));
        let (fos, slope) = as_in_the_app(def.clone(), "Morgenstern-Price", json!({}));
        let m = lower_bishop(&slope).expect("a warning");
        assert_eq!(
            m,
            format!("The minimum may be too high: a circle left out because it did not reach equilibrium, {ends}, has F = 1.189 with Bishop's method, below the reported 1.239. Run Bishop to compare.")
        );
        close(fos, 1.239, 3);
        // Taylor's chart (stability number 0.191 at 60°): F = 40 / (0.191 · 18 · 10).
        let (bishop, _) = as_in_the_app(def, "Bishop", json!({}));
        close(bishop, 40.0 / (0.191 * 180.0), 1);
        assert!(bishop <= 1.189 && bishop < 0.95 * fos, "{bishop}");
    }
}

#[test]
fn the_factor_named_is_the_one_bishop_gives_the_circle() {
    let def = face_def("ltr", 60.0, clay(40.0));
    let (fos, mut slope) = as_in_the_app(def, "Morgenstern-Price", json!({}));
    let [named, reported] = factors(&lower_bishop(&slope).unwrap());
    close(reported, fos, 3);
    // every circle left out, by Bishop's method: none is lower than the one named
    let mut left_out: Vec<SearchPlane> = slope
        .search()
        .iter()
        .filter(|p| p.converged == Some(false) && p.fos.is_none())
        .cloned()
        .collect();
    assert!(left_out.len() > 100);
    slope
        .update_analysis_options(&serde_json::from_value(json!({ "method": "Bishop" })).unwrap())
        .unwrap();
    evaluate_planes(&slope, &mut left_out).unwrap();
    let lowest = left_out.iter().filter_map(|p| p.fos).fold(9.0, f64::min);
    close(named, lowest, 3);
}

#[test]
fn spencer_warns_too_and_bishop_and_janbu_never() {
    let def = |angle| face_def("ltr", angle, clay(40.0));
    let spencer =
        json!({ "intersliceFunction": "constant", "iterations": 300, "refinedIterations": 0 });
    let warned = [55.0, 60.0, 65.0, 70.0].iter().any(|&a| {
        lower_bishop(&as_in_the_app(def(a), "Morgenstern-Price", spencer.clone()).1).is_some()
    });
    assert!(warned);
    for method in ["Bishop", "Janbu"] {
        assert_eq!(
            lower_bishop(&as_in_the_app(def(60.0), method, json!({})).1),
            None
        );
    }
}

/// The lowest Bishop factor (the point λ = 0) of the circles left out.
fn lowest_left_out(planes: &[SearchPlane]) -> f64 {
    planes
        .iter()
        .filter(|p| p.fos.is_none())
        .filter_map(|p| p.lff_array.as_ref()?.iter().find(|e| e[0] == 0.0))
        .map(|e| e[1])
        .filter(|&f| f > 0.0)
        .fold(9.0, f64::min)
}

/// The margin is 1 %: a circle left out 1.16 % below the minimum warns, one
/// 0.91 % below it does not.
#[test]
fn a_difference_warns_from_one_percent() {
    let at = |angle| {
        let def = face_def("ltr", angle, clay(40.0));
        let (fos, slope) = as_in_the_app(def, "Morgenstern-Price", json!({}));
        (fos, lowest_left_out(slope.search()), slope)
    };
    let (fos, lowest, slope) = at(55.0);
    close(fos, 1.2473, 4);
    close(lowest, 1.2329, 4);
    assert_eq!(factors(&lower_bishop(&slope).unwrap()), [1.233, 1.247]);

    let (fos, lowest, slope) = at(70.0);
    close(fos, 1.0803, 4);
    close(lowest, 1.0704, 4);
    assert_eq!(lower_bishop(&slope), None);
}

/// The point λ = 0 only picks the circles to evaluate: what counts is the
/// factor Bishop's method gives them, which can be higher (a first pair
/// that had not converged).
#[test]
fn a_low_start_value_alone_does_not_warn() {
    let def = face_def("ltr", 70.0, clay(40.0));
    let (_, mut slope) = as_in_the_app(def, "Morgenstern-Price", json!({}));
    let mut planes = slope.search().to_vec();
    for p in planes.iter_mut().filter(|p| p.fos.is_none()) {
        for e in p.lff_array.iter_mut().flatten().filter(|e| e[0] == 0.0) {
            e[1] *= 0.9;
        }
    }
    slope.set_search_results(planes);
    assert_eq!(lower_bishop(&slope), None);
}

#[test]
fn the_circle_named_starts_at_the_bottom_of_its_tension_crack() {
    let def = face_def("ltr", 60.0, clay(40.0));
    let crack = json!({ "tensionCrackDepth": 0.5 });
    let (_, slope) = as_in_the_app(def, "Morgenstern-Price", crack);
    assert_eq!(
        lower_bishop(&slope).unwrap(),
        "The minimum may be too high: a circle left out because it did not reach equilibrium, from (-7.475, 9.5) to (5.757, 0.029), has F = 1.139 with Bishop's method, below the reported 1.169. Run Bishop to compare."
    );
}

/// A combined strength with c′ above cu: the undrained strength governs also
/// at the bases with N′ < 0, so the factor does not depend on N′ there.
#[test]
fn tension_does_not_matter_where_the_undrained_strength_governs() {
    let model = json!({ "kind": "s-f-depth", "unitWeight": 18, "suRef": 40, "depthRef": 0, "rate": 0, "drainedCohesion": 60, "drainedFrictionAngle": 10 });
    let def = face_def("ltr", 60.0, model);
    let (_, slope) = as_in_the_app(def, "Morgenstern-Price", json!({}));
    assert_eq!(factors(&lower_bishop(&slope).unwrap()), [1.189, 1.239]);
}

#[test]
fn circles_whose_bishop_factor_says_nothing_are_not_named() {
    // Drained, 75°: Bishop's factor of the lowest circle left out is 2 %
    // lower, but rests on tension at bases with friction near the crest.
    let def = json!({
        "orientation": "ltr",
        "coordinates": [[-15, -2.5], [-15, 5], [0, 5], [1.34, 0], [16.34, 0], [16.34, -2.5]],
        "materials": [{ "name": "Soil", "model": mc(19.0, 6.0, 21.0) }],
    });
    let (fos, slope) = as_in_the_app(def, "Morgenstern-Price", json!({}));
    let lowest = lowest_left_out(slope.search());
    assert!(lowest < 0.99 * fos, "{lowest} {fos}");
    assert_eq!(lower_bishop(&slope), None);

    // Undrained: the circles named otherwise, as composite or non-circular
    // surfaces or as left out for another reason than equilibrium.
    let def = face_def("ltr", 60.0, clay(40.0));
    let (_, slope) = as_in_the_app(def, "Morgenstern-Price", json!({}));
    assert!(lower_bishop(&slope).is_some());
    let changes: [fn(&mut SearchPlane); 4] = [
        |p| p.composite = Some(vec![p.lc, p.rc]),
        // (the circle's own arc as a polyline: Bishop has a factor for it too)
        |p| {
            let (x0, x1) = (p.lc[0], p.rc[0]);
            let on_arc = |i: i32| {
                let x = x0 + (x1 - x0) * f64::from(i) / 20.0;
                [x, p.cy - (p.radius.powi(2) - (x - p.cx).powi(2)).sqrt()]
            };
            let mut points: Vec<_> = (0..=20).map(on_arc).collect();
            (points[0], points[20]) = (p.lc, p.rc);
            p.points = Some(points);
        },
        |p| p.rejection = Some(SurfaceRejection::TooShallow),
        // (solved, but rejected for m_α ≤ 0: it did reach equilibrium)
        |p| p.converged = Some(true),
    ];
    for change in changes {
        let mut planes = slope.search().to_vec();
        planes
            .iter_mut()
            .filter(|p| p.fos.is_none())
            .for_each(change);
        let mut s = slope.clone();
        s.set_search_results(planes);
        assert_eq!(lower_bishop(&s), None);
    }
}

#[test]
fn ordinary_slopes_do_not_get_the_warning() {
    let layered = json!({
        "orientation": "ltr",
        "coordinates": [[-30, -10], [-30, 8], [0, 8], [16, 0], [46, 0], [46, -10]],
        "materials": [
            { "name": "Fill", "model": mc(19.0, 3.0, 33.0) },
            { "name": "Clay", "model": clay(45.0) },
        ],
        "materialBoundaries": [{ "coordinates": [[-30, 2], [12, 2]] }],
        "regionAssignments": [
            { "point": [-29, 5], "materialName": "Fill" },
            { "point": [-29, -4], "materialName": "Clay" },
        ],
        "waterTable": { "mode": "custom", "value": [[-30, 4], [0, 3], [16, 0], [46, 0]] },
        "udls": [{ "magnitude": 15, "x1": -7, "x2": -1 }],
    });
    for def in [
        layered,
        face_def("ltr", 27.0, clay(45.0)),
        face_def("ltr", 34.0, mc(19.0, 5.0, 30.0)),
        face_def("ltr", 45.0, mc(19.0, 12.0, 32.0)),
    ] {
        let (_, slope) = as_in_the_app(def, "Morgenstern-Price", json!({}));
        assert_eq!(lower_bishop(&slope), None);
    }
}

/// With design values every factor is that of the reduced strength.
#[test]
fn with_partial_factors_the_warning_compares_the_design_factors() {
    let def = face_def("ltr", 60.0, clay(60.0));
    let factors_of = json!({ "partialFactors": { "cu": 1.5, "cohesion": 1.3, "tanPhi": 1.3, "variableLoad": 1.4 } });
    let (_, slope) = as_in_the_app(def, "Morgenstern-Price", factors_of);
    assert_eq!(factors(&lower_bishop(&slope).unwrap()), [1.189, 1.239]);
}

#[cfg(feature = "rayon")]
#[test]
fn the_warning_is_the_same_on_one_and_four_threads() {
    let def = face_def("ltr", 60.0, clay(40.0));
    let (_, serial) = as_in_the_app(def.clone(), "Morgenstern-Price", json!({}));
    let expected = lower_bishop(&serial);
    assert!(expected.is_some());
    let def: SlopeDefinition = serde_json::from_value(def).unwrap();
    let canonical = to_canonical_slope_definition(&def, None).unwrap();
    let options: AnalysisOptionsPatch = serde_json::from_value(json!({
        "method": "Morgenstern-Price", "slices": 30, "iterations": 1000, "refinedIterations": 500,
        "tolerance": 0.001, "compositeSurfaces": true,
    }))
    .unwrap();
    for threads in [1, 4] {
        let pool = rayon::ThreadPoolBuilder::new()
            .num_threads(threads)
            .build()
            .unwrap();
        let result = pool.install(|| {
            let evaluator = Rayon::default();
            let mut ctx = RunCtx {
                retention: SliceRetention::Critical,
                ..RunCtx::with_evaluator(&evaluator)
            };
            run_analysis(&canonical, &options, &mut ctx).unwrap()
        });
        let warnings = result.warnings.unwrap();
        let w = warnings
            .iter()
            .find(|w| w.code == AnalysisWarningCode::LowerBishopFactor);
        assert_eq!(w.map(|w| w.message.clone()), expected, "{threads} threads");
    }
}

#[test]
fn a_pile_with_a_moment_capacity_says_what_the_bending_check_leaves_out() {
    let def = |pile: Value| {
        json!({
            "coordinates": [[0, 0], [0, 15], [15, 15], [30, 5], [50, 5], [50, 0]],
            "materials": [{ "name": "soil", "model": { "kind": "mohr-coulomb", "unitWeight": 19, "cohesion": 8, "frictionAngle": 25 } }],
            "piles": [pile],
            "analysisLimits": { "entryLeftX": 2, "entryRightX": 14, "exitLeftX": 30, "exitRightX": 45 },
        })
    };
    let pile = json!({ "x1": 22, "y1": 10.3, "x2": 22, "y2": 0.5, "diameter": 0.6, "spacing": 2, "force": 100 });
    let mut with = pile.clone();
    with["momentCapacity"] = json!(500);
    let run = |d: Value| {
        let d: SlopeDefinition = serde_json::from_value(d).unwrap();
        let mut s = build_slope(&to_canonical_slope_definition(&d, None).unwrap()).unwrap();
        analyse_slope(&mut s, &mut RunCtx::default()).unwrap();
        codes(&s)
    };
    assert!(run(def(with)).contains(&AnalysisWarningCode::PileBendingAtSurface));
    assert!(!run(def(pile)).contains(&AnalysisWarningCode::PileBendingAtSurface));
}

#[test]
fn reinforcement_with_a_short_embedment_is_named() {
    // a clay slope with one circle; the sheets end `behind` metres past it
    let sheets = |behind: &[f64], pullout: Value| {
        let d = json!({
            "coordinates": [[-20, -15], [-20, 0], [0, 0], [10, 5], [30, 5], [30, -15]],
            "materials": [{ "name": "Clay", "model": { "kind": "undrained", "unitWeight": 18, "undrainedShearStrength": 25 } }],
            "customSearchPlanes": [{ "cx": 2, "cy": 8, "radius": 10 }],
            "customPlanesOnly": true,
            // at y = 0 the circle is at x = 2 ± 6: 8 on the crest side
            "reinforcements": behind.iter().map(|b| json!({
                "x1": 3, "y1": 0, "x2": 8.0 + b, "y2": 0, "tensileCapacity": 100, "application": "passive", "pullout": pullout,
            })).collect::<Vec<_>>(),
        });
        let d: SlopeDefinition = serde_json::from_value(d).unwrap();
        let mut s = build_slope(&to_canonical_slope_definition(&d, None).unwrap()).unwrap();
        analyse_slope(&mut s, &mut RunCtx::default()).unwrap();
        warnings(&s, None)
            .into_iter()
            .find(|w| w.code == AnalysisWarningCode::ReinforcementShortEmbedment)
            .map(|w| w.message)
    };
    let interface = json!({ "kind": "interface", "adhesion": 0, "frictionAngle": 20 });
    assert_eq!(sheets(&[1.5], interface.clone()), None);
    let one = sheets(&[1.5, 0.5], interface.clone()).unwrap();
    assert!(
        one.starts_with("Reinforcement 2 reaches less than the minimum embedment length"),
        "{one}"
    );
    let two = sheets(&[0.5, 1.5, 0.2, 0.9], interface).unwrap();
    assert!(two.starts_with("Reinforcement 1, 3 and 4 reach "), "{two}");
    let off = json!({ "kind": "interface", "adhesion": 0, "frictionAngle": 20, "minEmbedment": 0 });
    assert_eq!(sheets(&[0.5], off), None);
}

// ── rapid drawdown and combined strengths ─────────────────────────

/// An upstream face, 15 m high at 2:1, with the reservoir drawn down from 13 m to its toe.
fn upstream_face(model: Value, drawdown: bool) -> Slope {
    let mut d = json!({
        "coordinates": [[0, -10], [0, 0], [30, 15], [60, 15], [60, -10]],
        "materials": [{ "name": "Fill", "model": model }],
        "waterTable": { "mode": "custom", "value": [[0, 0], [60, 0]], "followBoundary": false },
        "orientation": "rtl",
        "customSearchPlanes": [{ "cx": 12, "cy": 32, "radius": 30 }],
        "customPlanesOnly": true,
    });
    if drawdown {
        d["rapidDrawdown"] = json!({ "waterBefore": [[0, 13], [60, 13]] });
    }
    let d: SlopeDefinition = serde_json::from_value(d).unwrap();
    let mut s = build_slope(&to_canonical_slope_definition(&d, None).unwrap()).unwrap();
    analyse_slope(&mut s, &mut RunCtx::default()).unwrap();
    assert!(s.search().iter().any(|p| p.fos.is_some()));
    s
}

fn with(mut model: Value, key: &str, value: Value) -> Value {
    model[key] = value;
    model
}

#[test]
fn a_drawdown_with_shansep_soil_says_that_no_drained_strength_is_compared() {
    let clay =
        json!({ "kind": "shansep", "unitWeight": 18, "ratio": 0.25, "exponent": 0.8, "ocr": 2 });
    let code = AnalysisWarningCode::DrawdownShansepNotChecked;
    let on = warnings(&upstream_face(clay.clone(), true), None);
    let found: Vec<_> = on.iter().filter(|w| w.code == code).collect();
    assert_eq!(found.len(), 1);
    assert!(found[0].message.contains("SHANSEP soil (Fill)"));
    assert!(!on
        .iter()
        .any(|w| w.code == AnalysisWarningCode::DrawdownNoEnvelope));
    assert!(!codes(&upstream_face(clay, false)).contains(&code));
    assert!(!codes(&upstream_face(mc(19.0, 5.0, 28.0), true)).contains(&code));
}

#[test]
fn a_drawdown_with_cohesive_soil_without_an_envelope_says_it_is_taken_as_free_draining() {
    let code = AnalysisWarningCode::DrawdownNoEnvelope;
    let has = |model: Value, drawdown: bool| codes(&upstream_face(model, drawdown)).contains(&code);
    let soil = mc(19.0, 5.0, 28.0);
    let on = warnings(&upstream_face(soil.clone(), true), None);
    let found: Vec<_> = on.iter().filter(|w| w.code == code).collect();
    assert_eq!(found.len(), 1);
    assert!(found[0].message.contains("no drawdown envelope (Fill)"));
    assert!(!has(soil.clone(), false));
    let envelope = json!({ "cohesion": 15, "frictionAngle": 12 });
    assert!(!has(with(soil.clone(), "drawdownStrength", envelope), true));
    // no cohesion; and soil whose strength is (also) undrained
    assert!(!has(mc(19.0, 0.0, 34.0), true));
    assert!(!has(mc(19.0, 40.0, 0.0), true));
    let combined = with(
        with(soil, "cohesionUndrained", json!(40)),
        "cFactor",
        json!(1),
    );
    assert!(!has(combined, true));
}

#[test]
fn a_combined_material_says_where_the_undrained_strength_replaces_a_negative_drained_one() {
    let code = AnalysisWarningCode::CombinedUndrainedInTension;
    let run = |method: &str, cohesion: f64, su: Option<f64>, high_pressure: bool| {
        let mut model = mc(18.0, cohesion, 30.0);
        if let Some(su) = su {
            model = with(
                with(model, "cohesionUndrained", json!(su)),
                "cFactor",
                json!(1),
            );
        }
        // a clay under a dry fill; with rᵤ on top of the water line its
        // pore pressure is above the normal stress where the line is high
        let mut d = json!({
            "coordinates": [[0, -10], [0, 10], [10, 10], [25, 0], [40, 0], [40, -10]],
            "materials": [
                { "name": "Fill", "model": mc(18.0, 5.0, 30.0) },
                { "name": "Clay", "model": model },
            ],
            "materialBoundaries": [{ "coordinates": [[0, 3], [20.5, 3]], "materialName": "" }],
            "regionAssignments": [
                { "point": [5, 8], "materialName": "Fill" },
                { "point": [5, -5], "materialName": "Clay" },
            ],
            "customSearchPlanes": [{ "cx": 22, "cy": 12, "radius": 15 }],
            "customPlanesOnly": true,
        });
        if high_pressure {
            d["materials"][1]["model"]["ru"] = json!(0.6);
            d["waterTable"] =
                json!({ "mode": "custom", "value": [[0, 6], [40, 6]], "freeWater": false });
        }
        let d: SlopeDefinition = serde_json::from_value(d).unwrap();
        let mut s = build_slope(&to_canonical_slope_definition(&d, None).unwrap()).unwrap();
        s.update_analysis_options(
            &serde_json::from_value(json!({ "method": method, "intersliceFunction": "constant" }))
                .unwrap(),
        )
        .unwrap();
        analyse_slope(&mut s, &mut RunCtx::default()).unwrap();
        assert!(s.search()[0].fos.is_some(), "{method}");
        s
    };
    for method in ["Bishop", "Janbu", "Morgenstern-Price"] {
        let s = run(method, 5.0, Some(8.0), true);
        let on = warnings(&s, None);
        let w = on.iter().find(|w| w.code == code).expect(method);
        let n = w.count.unwrap();
        assert!(n > 0);
        assert!(w.message.starts_with(&format!("{n} slice")));
        // those slices took the undrained strength, and not only for being lower
        let slices = s.search()[0].slices.as_deref().unwrap();
        let undrained = slices
            .iter()
            .filter(|x| x.undrained_governs == Some(true))
            .count();
        assert!(n < undrained, "{method}: {n} of {undrained}");
        // the same with the base normal forces given by the caller
        let mut copy = slices.to_vec();
        let p = &s.search()[0];
        let normals =
            solved_effective_normals(&s, &mut copy, p.fos.unwrap(), p.lff_array.as_deref());
        let given = warnings(&s, normals.as_deref());
        assert_eq!(
            given.iter().find(|w| w.code == code).unwrap().count,
            Some(n)
        );
        // the undrained strength only where it is the lower one (also at the
        // toe, where m_α < 0 at this low F); a material that is not combined
        assert!(!codes(&run(method, 5.0, Some(8.0), false)).contains(&code));
        assert!(!codes(&run(method, 5.0, None, false)).contains(&code));
    }
}
