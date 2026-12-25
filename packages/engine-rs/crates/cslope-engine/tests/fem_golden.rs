//! The factors of safety of the finite element analyses against golden
//! values (golden/fem.json, written by tools/golden-fem.ts from the engine
//! the app ships: WebAssembly).
//!
//! The other tests of the finite elements hold F to wide ranges, to the
//! bounds of limit analysis or to another solver. This one holds it to its
//! value, so that a change that moves it is seen: strength reduction with
//! each flow rule, water, refinement, stages, reinforcement and piles, and
//! the lower and upper bounds (the list is in tools/golden-fem.ts), on
//! coarse meshes of problems of golden/verification.json.
//!
//! Tolerances, relative: strength reduction 1e-6, as the searches of
//! verification_native.rs (F is a trial of the bisection, the same number
//! on every platform); the bounds 1e-4, the conic solver's accuracy, as
//! verification_bounds.rs.
#![allow(clippy::disallowed_methods)]

use cslope_engine::api::ctx::RunCtx;
use cslope_engine::fem::analysis::analyze_fem;
use cslope_engine::fem::lower_bound::lower_bound;
use cslope_engine::fem::upper_bound::upper_bound;
use cslope_engine::model::build_slope::build_slope;
use cslope_engine::model::canonical::to_canonical_slope_definition;
use cslope_engine::types::SlopeDefinition;
use serde_json::Value;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

const SRM_TOLERANCE: f64 = 1e-6;
const BOUND_TOLERANCE: f64 = 1e-4;

fn golden(file: &str) -> Vec<Value> {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../golden");
    let text = std::fs::read_to_string(path.join(file)).unwrap_or_else(|e| panic!("{file}: {e}"));
    let mut v: Value = serde_json::from_str(&text).expect("golden JSON");
    serde_json::from_value(v["cases"].take()).expect("cases")
}

/// The factor of safety of one case, and its tolerance.
fn run(case: &Value, problems: &[Value]) -> (f64, f64) {
    let problem = problems.iter().find(|p| p["id"] == case["id"]);
    let def = problem.expect("a verification problem")["definition"].clone();
    let def: SlopeDefinition = serde_json::from_value(def).expect("a slope definition");
    let slope = build_slope(&to_canonical_slope_definition(&def, None).unwrap()).unwrap();
    let mut ctx = RunCtx::default();
    let options = case["options"].clone();
    if case["analysis"] == "strength-reduction" {
        let options = serde_json::from_value(options).expect("FemAnalysisOptions");
        let r = analyze_fem(&slope, &options, &mut ctx).unwrap();
        return (r.factor_of_safety, SRM_TOLERANCE);
    }
    let options = serde_json::from_value(options).expect("bound options");
    let f = match case["analysis"].as_str() {
        Some("lower-bound") => {
            let r = lower_bound(&slope, &options, &mut ctx).unwrap();
            r.factor_of_safety
        }
        Some("upper-bound") => {
            let r = upper_bound(&slope, &options, &mut ctx).unwrap();
            r.factor_of_safety
        }
        other => panic!("analysis {other:?}"),
    };
    (f, BOUND_TOLERANCE)
}

#[test]
fn factors_of_safety_match_golden() {
    let cases = golden("fem.json");
    let problems = golden("verification.json");
    let next = AtomicUsize::new(0);
    let failures = Mutex::new(Vec::new());
    let threads = std::thread::available_parallelism().map_or(1, |n| n.get());
    std::thread::scope(|scope| {
        for _ in 0..threads {
            scope.spawn(|| loop {
                let i = next.fetch_add(1, Ordering::Relaxed);
                let Some(case) = cases.get(i) else { break };
                let (f, tolerance) = run(case, &problems);
                let fos = case["fos"].as_f64().unwrap();
                let rel = (f - fos) / fos;
                let name = format!(
                    "{} {} ({})",
                    case["id"].as_str().unwrap(),
                    case["analysis"].as_str().unwrap(),
                    case["covers"].as_str().unwrap()
                );
                println!("{name}: F {f:?}, relative difference {rel:e}");
                if rel.is_nan() || rel.abs() > tolerance {
                    failures.lock().unwrap().push(format!(
                        "{name}: F {f:?} vs {fos:?} ({:+.2} %)",
                        rel * 100.0
                    ));
                }
            });
        }
    });
    let failures = failures.into_inner().unwrap();
    assert!(cases.len() >= 22, "too few analyses: {}", cases.len());
    assert!(
        failures.is_empty(),
        "{} finite element factors of safety that differ from the golden ones:\n{}",
        failures.len(),
        failures.join("\n")
    );
}
