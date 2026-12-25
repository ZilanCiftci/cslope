//! The number of evaluations of a Monte Carlo sample: one, also with
//! `SliceRetention::Critical`, which drops the slices of each surface and
//! evaluates the critical one again at the end to restore them.
//!
//! Counted in marches of the Morgenstern-Price march solver
//! (`MARCH_COUNTER`). The counter and the choice of the solver are the
//! process's, so the test is alone in its file.
#![allow(clippy::disallowed_methods)]

mod common;

use cslope_engine::api::ctx::{RunCtx, SliceRetention};
use cslope_engine::model::canonical::to_canonical_slope_definition;
use cslope_engine::model::mp_march::MARCH_COUNTER;
use cslope_engine::model::reliability::{ReliabilityOptions, ReliabilityStep, ReliabilitySteps};
use cslope_engine::model::slope::AnalysisOptionsPatch;
use cslope_engine::model::solvers::{analyse_slope, set_morgenstern_price_solver, MpSolver};
use cslope_engine::types::SlopeDefinition;
use serde_json::json;
use std::sync::atomic::Ordering;

fn marches<T>(run: impl FnOnce() -> T) -> (T, usize) {
    let before = MARCH_COUNTER.load(Ordering::Relaxed);
    let r = run();
    (r, MARCH_COUNTER.load(Ordering::Relaxed) - before)
}

#[test]
fn a_monte_carlo_sample_is_evaluated_once() {
    set_morgenstern_price_solver(MpSolver::March);
    let def: SlopeDefinition = serde_json::from_value(json!({
        "coordinates": [[0, -10], [0, 10], [10, 10], [25, 0], [40, 0], [40, -10]],
        "materials": [{ "name": "A", "model": { "kind": "mohr-coulomb", "unitWeight": 19, "cohesion": 8, "frictionAngle": 25 } }],
        "customSearchPlanes": [{ "cx": 22, "cy": 18, "radius": 18.5 }],
        "customPlanesOnly": true,
    }))
    .unwrap();
    let def = to_canonical_slope_definition(&def, None).unwrap();
    let options: AnalysisOptionsPatch =
        serde_json::from_value(json!({ "method": "Morgenstern-Price", "slices": 30 })).unwrap();
    let ro: ReliabilityOptions =
        serde_json::from_value(json!({ "method": "monte-carlo", "samples": 20 })).unwrap();
    let variables =
        serde_json::from_value::<Vec<_>>(json!([{ "material": 0, "field": "cohesion", "sd": 2 }]))
            .unwrap();

    let mut steps = ReliabilitySteps::new(&def, &options, &variables, &ro);
    assert_eq!(steps.resume(None).unwrap(), ReliabilityStep::Analyse);
    analyse_slope(steps.slope_mut(), &mut RunCtx::default()).unwrap();
    assert_eq!(steps.resume(None).unwrap(), ReliabilityStep::Samples);
    let (sampler, values) = steps.samples();
    assert_eq!(values.len(), 20);

    for v in values {
        let sample = |retention: SliceRetention| {
            let mut slope = sampler.slope().clone();
            let mut ctx = RunCtx {
                retention,
                ..RunCtx::default()
            };
            let r = marches(|| sampler.sample_on(&mut slope, v, &mut ctx).unwrap());
            assert_eq!(ctx.retention, retention, "the context is the caller's");
            r
        };
        let (f, once) = sample(SliceRetention::All);
        assert!(f.is_some() && once > 0);
        assert_eq!(sample(SliceRetention::Critical), (f, once));
    }
}
