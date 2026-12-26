//! Trials of the strength reduction that Newton's method must not give up
//! (fem/newton.rs, LS_STEPS and REST_FACTOR): a nailed slope with the
//! tension cut-off, whose iteration needs steps shorter than 2⁻⁹, and V049,
//! where rounding decided whether a trial near collapse failed (issue #287).
#![allow(clippy::disallowed_methods)]

use cslope_engine::api::ctx::RunCtx;
use cslope_engine::fem::analysis::{analyze_fem, FemAnalysisResult};
use cslope_engine::model::build_slope::build_slope;
use cslope_engine::model::canonical::to_canonical_slope_definition;
use cslope_engine::types::SlopeDefinition;
use serde_json::{json, Value};

fn run(definition: &Value, options: Value) -> FemAnalysisResult {
    let def: SlopeDefinition = serde_json::from_value(definition.clone()).unwrap();
    let slope = build_slope(&to_canonical_slope_definition(&def, None).unwrap()).unwrap();
    let options = serde_json::from_value(options).unwrap();
    analyze_fem(&slope, &options, &mut RunCtx::default()).unwrap()
}

/// 10 m slope at 2.5:1 (V:H), c′ = 5 kPa, φ′ = 30°, three nails with plates.
fn nailed_slope() -> Value {
    let nail = |x: f64, y: f64, length: f64, deg: f64| {
        let t = deg.to_radians();
        json!({
            "x1": x, "y1": y, "x2": x + length * t.cos(), "y2": y - length * t.sin(),
            "tensileCapacity": 100, "spacing": 1.5, "application": "passive",
            "end1Capacity": 50, "pullout": { "kind": "bond", "strength": 15 },
        })
    };
    json!({
        "coordinates": [[-10, -8], [-10, 0], [0, 0], [4, 10], [30, 10], [30, -8]],
        "materials": [{ "name": "Soil", "model": { "kind": "mohr-coulomb", "unitWeight": 20, "cohesion": 5, "frictionAngle": 30 } }],
        "reinforcements": [nail(1.0, 2.5, 9.0, 15.0), nail(2.0, 5.0, 9.0, 15.0), nail(3.0, 7.5, 9.0, 10.0)],
    })
}

#[test]
fn a_nailed_slope_with_the_tension_cut_off_does_not_fail_below_its_limit() {
    // With the line search ending at 2⁻⁹ these gave 0 and 0.8085. Runs with
    // an elastic step, or a line search on the energy, converge up to 0.716
    // and 0.918.
    for (rule, at_least, at_most) in [("davis-b", 0.71, 0.73), ("associated", 0.91, 0.93)] {
        let r = run(
            &nailed_slope(),
            json!({ "flowRule": rule, "tensionCutoff": true, "elementSize": 0.6 }),
        );
        let f = r.factor_of_safety;
        println!("{rule}: {f}");
        assert!((at_least..at_most).contains(&f), "{rule}: {f}");
    }
}

#[test]
fn rounding_of_the_unit_weights_does_not_decide_the_factor_of_v049() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../golden");
    let text = std::fs::read_to_string(path.join("verification.json")).unwrap();
    let golden: Value = serde_json::from_str(&text).unwrap();
    let cases = golden["cases"].as_array().unwrap();
    let definition = &cases.iter().find(|c| c["id"] == "V049").unwrap()["definition"];
    // × (1 + k · 8 ε): 1.245, 1.215, 1.221 and 1.245 before
    let factors: Vec<f64> = std::thread::scope(|scope| {
        let mut threads = Vec::new();
        for k in 0..4 {
            let mut d = definition.clone();
            for m in d["materials"].as_array_mut().unwrap() {
                let w = &mut m["model"]["unitWeight"];
                *w = json!(w.as_f64().unwrap() * (1.0 + f64::from(k) * 8.0 * f64::EPSILON));
            }
            threads.push(scope.spawn(move || {
                let options = json!({
                    "flowRule": "davis-b",
                    "fTolerance": 0.005,
                    "adaptive": { "levels": 3, "tolerance": 0.01 },
                });
                run(&d, options).factor_of_safety
            }));
        }
        threads.into_iter().map(|t| t.join().unwrap()).collect()
    });
    println!("V049: {factors:?}");
    for f in &factors {
        assert!((f - factors[0]).abs() <= 0.005, "{factors:?}");
        assert!((1.24..1.30).contains(f), "{factors:?}");
    }
}
