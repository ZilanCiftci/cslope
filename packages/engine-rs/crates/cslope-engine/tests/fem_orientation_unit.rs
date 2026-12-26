//! The app's finite element summary of a slope that faces left: the mesh,
//! the plastic zone and the displacements lie in the model as drawn (the
//! analysis runs on the slope mirrored to slide to the right).

use cslope_engine::api::ctx::RunCtx;
use cslope_engine::fem::analysis::{analyze_fem, FemAnalysisOptions};
use cslope_engine::fem::initial_stress::prepare_fe_model;
use cslope_engine::fem::srm::SrmOptions;
use cslope_engine::fem::summary::{fem_analysis_options, run_fem_summary};
use cslope_engine::js::math as jsm;
use cslope_engine::model::build_slope::build_slope;
use cslope_engine::model::canonical::to_canonical_slope_definition;
use cslope_engine::types::{FemAnalysisSettings, FemResultSummary, InitialStress, SlopeDefinition};
use serde_json::{json, Value};
use std::collections::HashMap;

const W: f64 = 80.0;

/// Ground of the left-facing slope (toe at x = 17, crest at x = 57) at x.
fn ground_left(x: f64) -> f64 {
    if x <= 17.0 {
        15.0
    } else if x >= 57.0 {
        35.0
    } else {
        15.0 + (x - 17.0) * 0.5
    }
}

fn definition(left_facing: bool, orientation: Option<&str>) -> SlopeDefinition {
    let left = [
        [0.0, 0.0],
        [0.0, 15.0],
        [17.0, 15.0],
        [57.0, 35.0],
        [W, 35.0],
        [W, 0.0],
    ];
    let coordinates: Vec<[f64; 2]> = if left_facing {
        left.to_vec()
    } else {
        left.iter().map(|p| [W - p[0], p[1]]).collect()
    };
    let mut def: Value = json!({
        "coordinates": coordinates,
        "materials": [{ "name": "Soil", "model": { "kind": "mohr-coulomb", "unitWeight": 19, "cohesion": 8, "frictionAngle": 25 } }],
        "waterTable": { "mode": "none" },
    });
    if let Some(o) = orientation {
        def["orientation"] = json!(o);
    }
    serde_json::from_value(def).expect("definition")
}

fn settings() -> FemAnalysisSettings {
    let mut s = cslope_engine::types::default_fem_settings();
    s.enabled = true;
    s.element_size = Some(4.0);
    s.refinement_levels = 0.0;
    s.limit_analysis = Some(false);
    s
}

fn run(def: &SlopeDefinition) -> FemResultSummary {
    run_fem_summary(def, &settings(), &mut RunCtx::default()).expect("finite element summary")
}

/// Centroid of the elements with at least half the largest strain increment.
fn plastic_centroid(r: &FemResultSummary) -> [f64; 2] {
    let field = r.shear_increment.as_ref().unwrap_or(&r.plastic_shear);
    let max = field.iter().copied().fold(0.0, jsm::max);
    let (mut sx, mut sy, mut n) = (0.0, 0.0, 0.0);
    for (e, &v) in field.iter().enumerate() {
        if v < 0.5 * max {
            continue;
        }
        for k in 0..3 {
            sx += r.x[r.triangles[3 * e + k]];
            sy += r.y[r.triangles[3 * e + k]];
        }
        n += 3.0;
    }
    [sx / n, sy / n]
}

#[test]
fn a_left_facing_slope_gives_its_mesh_and_plastic_zone_where_it_is_drawn() {
    for orientation in [Some("rtl"), None] {
        let left = run(&definition(true, orientation));
        let right = run(&definition(false, orientation.map(|_| "ltr")));
        assert!((left.factor_of_safety - right.factor_of_safety).abs() < 1e-9);
        // every node in the soil, under the left-facing ground
        for (i, (&x, &y)) in left.x.iter().zip(&left.y).enumerate() {
            assert!((-1e-4..=W + 1e-4).contains(&x), "node {i} at x = {x}");
            assert!(
                y <= ground_left(x) + 1e-4,
                "node {i} at ({x}, {y}) above the ground"
            );
        }
        // the same mesh mirrored: x' = W − x, the x displacement negated and
        // each element's strain the same (nodes and elements matched by
        // position, whatever their numbering)
        assert_eq!(left.x.len(), right.x.len());
        assert_eq!(left.triangles.len(), right.triangles.len());
        let key = |x: f64, y: f64| (jsm::round(x * 1e3) as i64, jsm::round(y * 1e3) as i64);
        let right_nodes: HashMap<(i64, i64), usize> = (0..right.x.len())
            .map(|j| (key(W - right.x[j], right.y[j]), j))
            .collect();
        let du = |a: f64, b: f64| (a - b).abs() <= 1e-6 * (1.0 + jsm::max(a.abs(), b.abs()));
        for i in 0..left.x.len() {
            let j = right_nodes[&key(left.x[i], left.y[i])];
            assert!(du(left.displacement[2 * i], -right.displacement[2 * j]));
            assert!(du(
                left.displacement[2 * i + 1],
                right.displacement[2 * j + 1]
            ));
        }
        let centroid = |r: &FemResultSummary, e: usize, mirror: bool| {
            let t = &r.triangles[3 * e..3 * e + 3];
            let x = (r.x[t[0]] + r.x[t[1]] + r.x[t[2]]) / 3.0;
            let y = (r.y[t[0]] + r.y[t[1]] + r.y[t[2]]) / 3.0;
            key(if mirror { W - x } else { x }, y)
        };
        let right_elements: HashMap<(i64, i64), usize> = (0..right.plastic_shear.len())
            .map(|e| (centroid(&right, e, true), e))
            .collect();
        for e in 0..left.plastic_shear.len() {
            let f = right_elements[&centroid(&left, e, false)];
            assert!(du(left.plastic_shear[e], right.plastic_shear[f]));
        }
        // the plastic zone under the slope face, between the toe and the crest
        let [cx, cy] = plastic_centroid(&left);
        assert!(cx > 10.0 && cx < 64.0, "plastic zone centred at x = {cx}");
        assert!(
            cy < ground_left(cx),
            "plastic zone centred above the ground at ({cx}, {cy})"
        );
    }
}

/// Settings that cannot be meant are refused before the mesh is made, with
/// the value named (an element size of 0 or less never ended).
#[test]
fn settings_that_cannot_be_meant_are_refused() {
    let def = definition(true, None);
    let refused = |change: &dyn Fn(&mut FemAnalysisSettings), text: &str| {
        let mut s = settings();
        change(&mut s);
        let e = run_fem_summary(&def, &s, &mut RunCtx::default()).expect_err(text);
        assert!(e.message.contains(text), "{}: {}", text, e.message);
    };
    refused(
        &|s| s.element_size = Some(0.0),
        "the element size (elementSize) must be a positive number of metres, not 0.",
    );
    refused(&|s| s.element_size = Some(-1.0), "elementSize");
    refused(&|s| s.element_size = Some(f64::NAN), "elementSize");
    refused(&|s| s.element_size = Some(f64::INFINITY), "elementSize");
    refused(&|s| s.dilation_angle = f64::NAN, "dilationAngle");
    refused(
        &|s| s.dilation_angle = 90.0,
        "the dilation angle (dilationAngle) must be between −90° and 90°, not 90.",
    );
    refused(&|s| s.dilation_angle = -90.0, "dilationAngle");
    refused(&|s| s.dilation_angle = -1e300, "dilationAngle");
    refused(&|s| s.refinement_levels = -1.0, "refinementLevels");
    refused(&|s| s.refinement_levels = f64::NAN, "refinementLevels");
    let k0 = |s: &mut FemAnalysisSettings| s.initial_stress = Some(InitialStress::K0);
    refused(
        &|s| {
            k0(s);
            s.k0 = Some(Some(-0.5));
        },
        "K0 (k0) must be a finite number of 0 or more, not -0.5.",
    );
    refused(
        &|s| {
            k0(s);
            s.k0 = Some(Some(f64::INFINITY));
        },
        "k0",
    );
    refused(
        &|s| {
            k0(s);
            s.original_ground_level = Some(Some(f64::INFINITY));
        },
        "originalGroundLevel",
    );
    refused(
        &|s| s.material_stages = Some([("Soil".to_string(), f64::NAN)].into_iter().collect()),
        "materialStages",
    );

    // the values next to the limits are accepted, and K0 and the original
    // ground level are not read without the K0 procedure
    let accepted = |change: &dyn Fn(&mut FemAnalysisSettings)| {
        let mut s = settings();
        change(&mut s);
        s.check().unwrap();
    };
    accepted(&|_| ());
    accepted(&|s| s.dilation_angle = 89.9);
    accepted(&|s| s.dilation_angle = -89.9);
    accepted(&|s| {
        k0(s);
        s.k0 = Some(Some(0.0));
        s.original_ground_level = Some(Some(-5.0));
    });
    accepted(&|s| {
        s.k0 = Some(Some(-0.5));
        s.original_ground_level = Some(Some(f64::NAN));
    });
}

/// The same values are refused where the finite element analysis is called on
/// a slope with its own options, without the settings of a definition.
#[test]
fn options_that_cannot_be_meant_are_refused() {
    let slope = build_slope(&to_canonical_slope_definition(&definition(true, None), None).unwrap())
        .unwrap();
    let refused = |change: &dyn Fn(&mut FemAnalysisOptions), text: &str| {
        let mut o = fem_analysis_options(&settings());
        change(&mut o);
        let e = analyze_fem(&slope, &o, &mut RunCtx::default()).expect_err(text);
        assert!(e.message.contains(text), "{}: {}", text, e.message);
    };
    for h in [0.0, -1.0, f64::NAN, f64::INFINITY] {
        refused(
            &|o| o.model.element_size = Some(h),
            "The element size (elementSize) must be a positive number of metres, not ",
        );
    }
    for psi in [90.0, -90.0, f64::NAN, -1e300] {
        refused(
            &|o| {
                for p in o.model.material_parameters.iter_mut().flatten() {
                    p.1.dilation_angle = Some(psi);
                }
            },
            "must be between −90° and 90°, not ",
        );
    }
    let k0 = |o: &mut FemAnalysisOptions| o.initial.initial_stress = Some(InitialStress::K0);
    for v in [-0.5, f64::NAN, f64::INFINITY] {
        refused(
            &|o| {
                k0(o);
                o.initial.k0 = Some(v);
            },
            "K0 (k0) must be a finite number of 0 or more, not ",
        );
    }
    refused(
        &|o| {
            k0(o);
            o.initial.original_ground_level = Some(f64::INFINITY);
        },
        "The original ground level (originalGroundLevel) must be a finite number, not Infinity.",
    );

    refused(
        &|o| {
            o.initial.material_stages =
                Some([("Soil".to_string(), f64::NAN)].into_iter().collect());
        },
        "The construction stage of \"Soil\" (materialStages) must be a finite number, not NaN.",
    );

    // next to the limits the model is built
    let accepted = |change: &dyn Fn(&mut FemAnalysisOptions)| {
        let mut o = fem_analysis_options(&settings());
        change(&mut o);
        let trials = SrmOptions::default();
        if let Err(e) = prepare_fe_model(&slope, &o.model, &o.initial, &trials) {
            panic!("{}", e.message);
        }
    };
    for psi in [89.9, -89.9] {
        accepted(&|o| {
            for p in o.model.material_parameters.iter_mut().flatten() {
                p.1.dilation_angle = Some(psi);
            }
        });
    }
    accepted(&|o| {
        k0(o);
        o.initial.k0 = Some(0.0);
    });
    accepted(&|o| o.initial.k0 = Some(-0.5));
}
