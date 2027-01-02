//! Models of the unit tests inside the engine: the verification problems of
//! golden/verification.json, built with small searches.

use crate::api::ctx::RunCtx;
use crate::model::build_slope::build_slope;
use crate::model::canonical::to_canonical_slope_definition;
use crate::model::slope::{AnalysisOptionsPatch, Slope};
use crate::model::solvers::analyse_slope;
use crate::types::SlopeDefinition;
use serde_json::{json, Value};
use std::sync::OnceLock;

fn cases() -> &'static [Value] {
    static CASES: OnceLock<Vec<Value>> = OnceLock::new();
    CASES.get_or_init(|| {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../golden/verification.json"
        );
        let text = std::fs::read_to_string(path).unwrap();
        let mut all: Value = serde_json::from_str(&text).unwrap();
        serde_json::from_value(all["cases"].take()).unwrap()
    })
}

/// A verification problem in the engine's orientation, with the options of
/// its first check, a small circular search and `options` on top. `extra`:
/// members added to the definition.
pub fn verification_model(id: &str, extra: Value, options: Value) -> Slope {
    let case = cases().iter().find(|c| c["id"] == id).unwrap();
    let mut def = case["definition"].clone();
    for (key, value) in extra.as_object().unwrap() {
        def[key] = value.clone();
    }
    let def: SlopeDefinition = serde_json::from_value(def).unwrap();
    let mut slope = build_slope(&to_canonical_slope_definition(&def, None).unwrap()).unwrap();
    let small = json!({"slices": 30, "iterations": 150, "refinedIterations": 40});
    for patch in [case["checks"][0]["options"].clone(), small, options] {
        if patch.is_object() {
            let patch: AnalysisOptionsPatch = serde_json::from_value(patch).unwrap();
            slope.update_analysis_options(&patch).unwrap();
        }
    }
    slope
}

/// `verification_model` after its search.
pub fn analysed_model(id: &str, extra: Value, options: Value) -> Slope {
    let mut slope = verification_model(id, extra, options);
    analyse_slope(&mut slope, &mut RunCtx::default()).unwrap();
    slope
}
