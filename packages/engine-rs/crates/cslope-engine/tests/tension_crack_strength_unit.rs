//! The strength in the automatic depth of a tension crack
//! (`tensionCrackStrength`): full strength by default, or the developed
//! strength of USACE EM 1110-2-1902 (2003), eqs. 2-4 to 2-6 and C-36.
#![allow(clippy::disallowed_methods)]

mod common;
mod model_core_support;

use cslope_engine::api::ctx::RunCtx;
use cslope_engine::api::run_analysis::run_analysis;
use cslope_engine::model::build_slope::build_slope;
use cslope_engine::model::slices::{rankine_crack_depth, rankine_crack_depth_at};
use cslope_engine::model::slope::{AnalysisOptionsPatch, Slope};
use cslope_engine::model::solvers::analyse_slope;
use cslope_engine::types::{
    AnalysisResult, AnalysisWarningCode, SurfaceRejection, TensionCrackStrength,
};
use model_core_support::{close, def};
use serde_json::{json, Value};

const DEVELOPED: &str = "developed";

fn patch(o: Value) -> AnalysisOptionsPatch {
    serde_json::from_value(o).unwrap()
}

/// 10 m high, 1:1.5, with the crest at x < 10.
fn slope_def(material: Value) -> Value {
    json!({
        "orientation": "ltr",
        "coordinates": [[-10, -10], [-10, 10], [10, 10], [25, 0], [40, 0], [40, -10]],
        "materials": [{ "name": "M", "model": material }],
        "regionAssignments": [{ "point": [0, 0], "materialName": "M" }],
    })
}

fn c_phi() -> Value {
    json!({ "kind": "mohr-coulomb", "unitWeight": 20, "cohesion": 10, "frictionAngle": 30 })
}

fn clay(su: f64) -> Value {
    json!({ "kind": "undrained", "unitWeight": 18, "undrainedShearStrength": su })
}

fn slope(d: Value, o: Value) -> Slope {
    let mut s = build_slope(&def(d)).unwrap();
    s.update_analysis_options(&patch(o)).unwrap();
    s
}

/// The definition with one circle to analyse.
fn on_circle(mut d: Value, cx: f64, cy: f64, r: f64) -> Value {
    d["customSearchPlanes"] = json!([{ "cx": cx, "cy": cy, "radius": r }]);
    d["customPlanesOnly"] = json!(true);
    d
}

fn result(d: &Value, o: Value) -> AnalysisResult {
    run_analysis(&def(d.clone()), &patch(o), &mut RunCtx::default()).unwrap()
}

// ── The equation ──────────────────────────────────────────────────

#[test]
fn developed_depth_is_the_manuals_equation() {
    let s = slope(
        slope_def(c_phi()),
        json!({ "tensionCrackAuto": true, "tensionCrackStrength": DEVELOPED }),
    );
    let at = |f: f64| rankine_crack_depth_at(&s, 0.0, Some(f)).unwrap();
    // By hand for F = 1.5: cD = 10/1.5 = 6.667 kPa, tan φD = tan 30°/1.5
    // = 0.3849, φD = 21.052°, z = 2·6.667/20·tan(45° + 10.526°) = 0.9709 m.
    close(at(1.5), 0.970_945, 5);
    // F = 1 is the full strength: 2·10/20·tan 60° = 1.732 m
    close(at(1.0), 3f64.sqrt(), 9);
    assert_eq!(at(1.0), rankine_crack_depth(&s, 0.0).unwrap());
    // shallower the higher F is, deeper below 1, and none without a limit
    assert!(at(0.8) > at(1.0) && at(1.0) > at(1.2) && at(1.2) > at(1.5));
    assert_eq!(at(f64::INFINITY), 0.0);
}

#[test]
fn undrained_developed_depth_less_the_surcharge() {
    let mut d = slope_def(clay(27.0));
    d["udls"] = json!([{ "magnitude": 9, "x1": -10, "x2": 10 }]);
    let s = slope(
        d,
        json!({ "tensionCrackAuto": true, "tensionCrackStrength": DEVELOPED }),
    );
    // 2·(27/1.5)/18 − 9/18
    close(
        rankine_crack_depth_at(&s, 0.0, Some(1.5)).unwrap(),
        2.0 - 0.5,
        9,
    );
}

#[test]
fn full_strength_does_not_depend_on_the_factor_and_is_the_default() {
    for o in [
        json!({ "tensionCrackAuto": true }),
        json!({ "tensionCrackAuto": true, "tensionCrackStrength": "full" }),
    ] {
        let s = slope(slope_def(c_phi()), o);
        assert_eq!(s.tension_crack_strength(), TensionCrackStrength::Full);
        for f in [None, Some(0.5), Some(1.5)] {
            close(rankine_crack_depth_at(&s, 0.0, f).unwrap(), 3f64.sqrt(), 9);
        }
    }
}

// ── The analysis ──────────────────────────────────────────────────

/// Every surface of a search, as text.
fn search_text(o: Value) -> String {
    let mut s = slope(slope_def(c_phi()), o);
    analyse_slope(&mut s, &mut RunCtx::default()).unwrap();
    format!("{:?}", s.search())
}

#[test]
fn the_default_and_the_option_without_an_automatic_depth_change_nothing() {
    let auto = json!({ "method": "Bishop", "tensionCrackAuto": true });
    let mut full = auto.clone();
    full["tensionCrackStrength"] = json!("full");
    assert_eq!(search_text(auto), search_text(full));
    let depth = json!({ "method": "Bishop", "tensionCrackDepth": 1.5 });
    let mut developed = depth.clone();
    developed["tensionCrackStrength"] = json!(DEVELOPED);
    assert_eq!(search_text(depth), search_text(developed));
}

#[test]
fn the_crack_of_every_surface_agrees_with_its_factor() {
    for method in ["Bishop", "Janbu", "Morgenstern-Price"] {
        let o = json!({
            "method": method, "janbuCorrection": true, "tolerance": 0.001,
            "tensionCrackAuto": true, "tensionCrackStrength": DEVELOPED,
        });
        let mut s = slope(slope_def(c_phi()), o);
        let min = analyse_slope(&mut s, &mut RunCtx::default())
            .unwrap()
            .unwrap();
        assert!(min > 1.0, "{method}: {min}");
        let ground = |x: f64| {
            if x <= 10.0 {
                10.0
            } else {
                10.0 - (x - 10.0) / 1.5
            }
        };
        let mut cracks = 0;
        for p in s.search() {
            let (Some(f), Some([x, y])) = (p.fos, p.crack) else {
                continue;
            };
            assert_eq!(p.crack_from_soil, Some(true));
            // The factor the crack was formed with is within the tolerance of f.
            let depth = |f: f64| rankine_crack_depth_at(&s, x, Some(f)).unwrap();
            let z = ground(x) - y;
            assert!(
                z <= depth(f - 0.001) + 1e-6 && z >= depth(f + 0.001) - 1e-6,
                "{method}: F {f}, {z} m, {} m",
                depth(f)
            );
            cracks += 1;
        }
        assert!(cracks > 100, "{method}: {cracks}");
    }
}

#[test]
fn the_result_names_the_strength_and_has_a_shallower_crack_above_one() {
    let d = slope_def(c_phi());
    let run = |o: Value| {
        let mut all = json!({ "method": "Bishop" });
        for (k, v) in o.as_object().unwrap() {
            all[k] = v.clone();
        }
        let r = result(&d, all);
        (r.min_fos, r.critical_surface.unwrap().crack.unwrap())
    };
    let (_, full) = run(json!({ "tensionCrackAuto": true }));
    let (f, developed) =
        run(json!({ "tensionCrackAuto": true, "tensionCrackStrength": DEVELOPED }));
    assert!(f > 1.0);
    assert_eq!(full.strength, Some(TensionCrackStrength::Full));
    assert_eq!(developed.strength, Some(TensionCrackStrength::Developed));
    assert!(developed.top - developed.bottom < full.top - full.bottom);
    // an entered depth, and a base angle that cuts further in than the depth
    // from the soil, are not from the strength
    let (_, entered) = run(json!({ "tensionCrackDepth": 1 }));
    assert_eq!(entered.strength, None);
    let (_, angle) = run(json!({
        "tensionCrackAuto": true, "tensionCrackStrength": DEVELOPED, "tensionCrackAngle": 30,
    }));
    assert_eq!(angle.strength, None);
}

#[test]
fn water_in_the_crack_fills_the_developed_depth() {
    let d = on_circle(slope_def(clay(45.0)), 20.0, 18.0, 18.0);
    let mut s = slope(
        d,
        json!({
            "method": "Bishop", "tolerance": 0.0001, "maxIterations": 50, "tensionCrackAuto": true,
            "tensionCrackStrength": DEVELOPED, "tensionCrackWater": 1,
        }),
    );
    let f = analyse_slope(&mut s, &mut RunCtx::default())
        .unwrap()
        .unwrap();
    let z = 2.0 * 45.0 / f / 18.0;
    let first = &s.search()[0].slices.as_ref().unwrap()[0];
    close(first.y0_top - first.y0_bottom, z, 3);
    close(
        first.h_force.unwrap(),
        s.water_unit_weight() * z * z / 2.0,
        1,
    );
}

/// Full strength gives a crack deeper than the surface: no sliding mass.
/// The developed one does not, and the surface has a factor.
#[test]
fn a_surface_too_shallow_for_the_full_depth_starts_without_a_crack() {
    let d = on_circle(slope_def(clay(120.0)), 20.0, 18.0, 18.0);
    let run = |strength: &str| {
        let mut s = slope(
            d.clone(),
            json!({ "method": "Bishop", "tensionCrackAuto": true, "tensionCrackStrength": strength }),
        );
        let f = analyse_slope(&mut s, &mut RunCtx::default()).unwrap();
        (f, s.search()[0].clone())
    };
    let (f, p) = run("full");
    assert_eq!(f, None);
    assert_eq!(p.rejection, Some(SurfaceRejection::NoSlices));
    let (f, p) = run(DEVELOPED);
    let f = f.unwrap();
    assert!(f > 1.0 && p.converged == Some(true) && p.rejection.is_none());
    close(10.0 - p.crack.unwrap()[1], 2.0 * 120.0 / f / 18.0, 1);
}

/// A surface whose crack does not settle has no factor and is counted as
/// not converged. Here the strength of a stiff upper layer gives the depth
/// and the crack reaches the weak clay under it, where F rises with the
/// depth: the depth swings, also with more iterations. The result says so.
#[test]
fn a_crack_that_does_not_settle_gives_no_factor() {
    let mut layered = slope_def(clay(60.0));
    layered["materials"] =
        json!([{ "name": "M", "model": clay(60.0) }, { "name": "Weak", "model": clay(15.0) }]);
    layered["materialBoundaries"] =
        json!([{ "coordinates": [[-10, 5], [17.5, 5]], "materialName": "Weak" }]);
    layered["regionAssignments"] = json!([
        { "point": [0, 8], "materialName": "M" }, { "point": [0, 0], "materialName": "Weak" },
    ]);
    let d = on_circle(layered.clone(), 20.0, 18.0, 18.0);
    let o = |strength: &str| {
        json!({
            "method": "Bishop", "maxIterations": 50,
            "tensionCrackAuto": true, "tensionCrackStrength": strength,
        })
    };
    let mut s = slope(d.clone(), o("full"));
    assert!(analyse_slope(&mut s, &mut RunCtx::default())
        .unwrap()
        .is_some());
    let mut s = slope(d.clone(), o(DEVELOPED));
    assert_eq!(analyse_slope(&mut s, &mut RunCtx::default()).unwrap(), None);
    let p = &s.search()[0];
    assert_eq!(p.converged, Some(false));
    assert_eq!(p.rejection, Some(SurfaceRejection::CrackDepthNotSettled));
    let e = run_analysis(&def(d), &patch(o(DEVELOPED)), &mut RunCtx::default()).unwrap_err();
    assert!(
        e.message
            .contains("or full strength for the depth of the tension crack")
            && e.message.contains("with developed strength did not settle"),
        "{}",
        e.message
    );

    // in a search the others have a factor, and a warning counts these
    let warned = |strength: &str| {
        let r = result(&layered, o(strength));
        let w = r
            .warnings
            .iter()
            .flatten()
            .find(|w| w.code == AnalysisWarningCode::CrackDepthNotSettled)
            .map(|w| w.message.clone());
        (r.non_converged_surfaces.unwrap(), w)
    };
    let (n, message) = warned(DEVELOPED);
    let message = message.unwrap();
    assert!(n > 1 && message.contains("did not settle"), "{n} {message}");
    assert_eq!(warned("full").1, None);
}

/// Duncan, Wright and Brandon (2014), fig. 14.13 (p. 237): F against the
/// depth of the crack for a 12 ft embankment (c = 600 psf, φ = 5°, 115 pcf)
/// on 15 ft of clay (300 psf, 100 pcf). As read from the figure F is 1.54
/// without a crack and lowest, 1.40, at 8 to 10 ft. Their eq. 14.4 (the
/// manual's C-36) with F = 1.40 gives 7.9 ft; full strength gives 11.4 ft.
#[test]
fn the_developed_depth_is_near_the_lowest_factor_of_the_published_example() {
    let (ft, psf, pcf) = (0.3048, 0.047_880_26, 0.157_087_5);
    let (clay, top) = (15.0 * ft, 27.0 * ft);
    let toe = 20.0 + 36.0 * ft;
    let d = json!({
        "orientation": "ltr",
        "coordinates": [[0, 0], [0, clay], [0, top], [20, top], [toe, clay], [toe + 20.0, clay], [toe + 20.0, 0]],
        "materials": [
            { "name": "Fill", "model": { "kind": "mohr-coulomb", "unitWeight": 115.0 * pcf, "cohesion": 600.0 * psf, "frictionAngle": 5 } },
            { "name": "Clay", "model": { "kind": "undrained", "unitWeight": 100.0 * pcf, "undrainedShearStrength": 300.0 * psf } },
        ],
        "materialBoundaries": [{ "coordinates": [[0, clay], [toe, clay]], "materialName": "Clay" }],
        "regionAssignments": [{ "point": [5, clay + 1.0], "materialName": "Fill" }, { "point": [5, 1], "materialName": "Clay" }],
    });
    let run = |o: Value| {
        let mut all = json!({ "method": "Morgenstern-Price", "intersliceFunction": "constant", "slices": 40 });
        for (k, v) in o.as_object().unwrap() {
            all[k] = v.clone();
        }
        let r = result(&d, all);
        let crack = r.critical_surface.unwrap().crack;
        (r.min_fos, crack.map_or(0.0, |c| (c.top - c.bottom) / ft))
    };
    let (none, _) = run(json!({}));
    let (full, z_full) = run(json!({ "tensionCrackAuto": true }));
    let (developed, z_developed) =
        run(json!({ "tensionCrackAuto": true, "tensionCrackStrength": DEVELOPED }));
    close(none, 1.54, 2);
    close(developed, 1.40, 2);
    assert!(developed < full && full < none);
    assert!((z_developed - 7.9).abs() < 0.1, "{z_developed} ft");
    assert!((z_full - 11.4).abs() < 0.1, "{z_full} ft");
}
