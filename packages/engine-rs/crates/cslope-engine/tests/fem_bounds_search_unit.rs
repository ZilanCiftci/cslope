//! The search of the limit analysis bounds for the reduction F at which
//! λ(F) = 1 (fem/lower_bound.rs, fem/upper_bound.rs): the slope dλ/dF from
//! the dual variables of the conic programs, and the bounds the search ends
//! at, against a secant search written here on the same programs.
//!
//! Problems of golden/verification.json, on coarse meshes except V052a's.
#![allow(clippy::disallowed_methods)]

use cslope_engine::api::ctx::RunCtx;
use cslope_engine::fem::conic::{objective_slope, solve_clarabel, ConicProgram, ConicSolution};
use cslope_engine::fem::lower_bound::{lower_bound, lower_bound_problem, LowerBoundOptions};
use cslope_engine::fem::upper_bound::{upper_bound, upper_bound_problem};
use cslope_engine::model::build_slope::build_slope;
use cslope_engine::model::canonical::to_canonical_slope_definition;
use cslope_engine::model::slope::Slope;
use cslope_engine::types::SlopeDefinition;
use serde_json::{json, Value};

const F_TOLERANCE: f64 = 0.002;

/// (problem, element size, strength rule, F near the bounds): friction with
/// cohesion, the same with Davis B's strength, a water table, layers.
const CASES: [(&str, f64, &str, f64); 4] = [
    ("V055", 2.8575, "associated", 1.4),
    ("V055", 2.8575, "davis-b", 1.35),
    ("V003", 4.375, "associated", 1.15),
    ("V068", 2.0, "associated", 1.15),
];

fn problem(id: &str) -> Slope {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../golden");
    let text = std::fs::read_to_string(path.join("verification.json")).expect("golden file");
    let golden: Value = serde_json::from_str(&text).expect("golden JSON");
    let case = golden["cases"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == id)
        .expect("a verification problem");
    let def: SlopeDefinition =
        serde_json::from_value(case["definition"].clone()).expect("a slope definition");
    build_slope(&to_canonical_slope_definition(&def, None).unwrap()).unwrap()
}

fn options(v: Value) -> LowerBoundOptions {
    serde_json::from_value(v).expect("bound options")
}

fn case_options(size: f64, rule: &str) -> LowerBoundOptions {
    options(json!({
        "elementSize": size,
        "strengthRule": rule,
        "fTolerance": F_TOLERANCE,
        "materialParameters": { "*": { "dilationAngle": 0 } },
    }))
}

fn solve(prog: &ConicProgram) -> ConicSolution {
    let r = solve_clarabel(prog, 300.0);
    assert!(
        r.detail == "Solved" || r.detail == "AlmostSolved",
        "{}",
        r.detail
    );
    r
}

/// The programs of the lower and the upper bound as functions of F.
fn with_programs(
    slope: &Slope,
    o: &LowerBoundOptions,
    check: impl Fn(&str, &dyn Fn(f64) -> ConicProgram),
) {
    let lower = lower_bound_problem(slope, o).unwrap();
    check("lower", &|f| lower.program(f));
    let upper = upper_bound_problem(slope, o).unwrap();
    check("upper", &|f| upper.program(f));
}

#[test]
fn the_slope_from_the_dual_variables_is_the_derivative_of_the_load_factor() {
    for (id, size, rule, f) in CASES {
        with_programs(&problem(id), &case_options(size, rule), |bound, program| {
            let prog = program(f);
            let step = 1e-6 * f;
            let slope = objective_slope(&prog, &program(f + step), &solve(&prog), step);
            // a central difference; λ falls about as a power of F, so that
            // its error is of the order of the step squared, 1e-4
            let h = 0.01 * f;
            let difference =
                (solve(&program(f + h)).objective - solve(&program(f - h)).objective) / (2.0 * h);
            println!("{id} {rule} {bound}: slope {slope}, difference {difference}");
            assert!(slope < 0.0);
            assert!(
                (slope / difference - 1.0).abs() < 2e-3,
                "{id} {rule} {bound}: slope {slope}, difference {difference}"
            );
        });
    }
}

#[test]
fn the_bounds_lie_within_the_tolerance_of_the_root_a_secant_search_finds() {
    for (id, size, rule, start) in CASES {
        let (slope, o) = (problem(id), case_options(size, rule));
        let mut ctx = RunCtx::default();
        let lower = lower_bound(&slope, &o, &mut ctx).unwrap();
        let upper = upper_bound(&slope, &o, &mut ctx).unwrap();
        with_programs(&slope, &o, |bound, program| {
            let g = |ln_f: f64| solve(&program(ln_f.exp())).objective.ln();
            let (mut a, mut b) = (start.ln(), (1.02 * start).ln());
            let (mut ga, mut gb) = (g(a), g(b));
            while gb.abs() > 1e-5 {
                let next = b - gb * (b - a) / (gb - ga);
                (a, ga) = (b, gb);
                b = next;
                gb = g(b);
            }
            let root = b.exp();
            // the lower bound carries the loads, the upper bound does not
            let (f, below) = if bound == "lower" {
                (lower.factor_of_safety, root - lower.factor_of_safety)
            } else {
                (upper.factor_of_safety, upper.factor_of_safety - root)
            };
            println!("{id} {rule} {bound}: F {f}, root {root}");
            assert!(
                (-2e-5..=1.05 * F_TOLERANCE).contains(&below),
                "{id} {rule} {bound}: F {f}, root {root}"
            );
        });
    }
}

/// Without cohesion λ jumps with F, and a slope from a trial far from λ = 1
/// leads the search astray: used at every λ, it ended at 2.347 here.
#[test]
fn the_upper_bound_of_a_cohesionless_slope_is_not_lost_across_the_jump_of_lambda() {
    let r = upper_bound(
        &problem("V052a"),
        &options(json!({ "fTolerance": F_TOLERANCE })),
        &mut RunCtx::default(),
    )
    .unwrap();
    println!("F {}, {:?}", r.factor_of_safety, r.trials);
    // 2.0377 with the secant alone
    assert!((r.factor_of_safety - 2.0377).abs() <= F_TOLERANCE);
}

/// A cohesionless embankment on clay: λ falls from above 1 to about 0 at a
/// reduction where the slopes before the jump point beyond it. The search
/// must bisect to the jump, not stop on the far side of it (as V012's Davis B
/// upper bound did, 0.936 against 0.699).
#[test]
fn the_bounds_end_at_the_jump_of_lambda_of_a_cohesionless_face() {
    let def: SlopeDefinition = serde_json::from_value(json!({
        "coordinates": [[0, 0], [0, 9], [10, 9], [16, 5], [28, 5], [28, 0]],
        "materials": [
            { "name": "sand", "model": { "kind": "mohr-coulomb", "unitWeight": 20, "cohesion": 0, "frictionAngle": 33 } },
            { "name": "clay", "model": { "kind": "undrained", "unitWeight": 17, "undrainedShearStrength": 18 } },
        ],
        "materialBoundaries": [{ "coordinates": [[0, 5], [28, 5]], "materialName": "clay" }],
    }))
    .unwrap();
    let slope = build_slope(&to_canonical_slope_definition(&def, None).unwrap()).unwrap();
    for rule in ["associated", "davis-b"] {
        let o = case_options(1.5, rule);
        let mut ctx = RunCtx::default();
        let lower = lower_bound(&slope, &o, &mut ctx).unwrap();
        let upper = upper_bound(&slope, &o, &mut ctx).unwrap();
        for r in [&lower.trials, &upper.trials] {
            println!(
                "{rule} {:?}",
                r.iter().map(|t| (t.f, t.lambda)).collect::<Vec<_>>()
            );
        }
        with_programs(&slope, &o, |bound, program| {
            // λ at the bound, and just past it on the other side of λ = 1
            let (f, past) = if bound == "lower" {
                (lower.factor_of_safety, 1.1 * F_TOLERANCE)
            } else {
                (upper.factor_of_safety, -1.1 * F_TOLERANCE)
            };
            let at = solve(&program(f)).objective;
            let beyond = solve(&program(f + past)).objective;
            println!("{rule} {bound}: λ({f}) = {at}, λ({}) = {beyond}", f + past);
            assert!((at - 1.0) * past >= 0.0, "{rule} {bound}: λ({f}) = {at}");
            assert!(
                (beyond - 1.0) * past < 0.0,
                "{rule} {bound}: λ({}) = {beyond}",
                f + past
            );
        });
    }
}

/// Clay on a much stronger layer that no mechanism enters: above a sufficient
/// strength the layer's strength does not matter. The solver's tolerance
/// multiplied by a strength of 1e6 kPa took 7 % off the upper bound, which
/// then lay below the lower one.
#[test]
fn the_upper_bound_does_not_fall_with_the_strength_of_a_layer_the_mechanism_avoids() {
    let bounds = |strength: f64| {
        let def: SlopeDefinition = serde_json::from_value(json!({
            "coordinates": [[0, 0], [0, 14], [12, 14], [24, 8], [40, 8], [40, 0]],
            "materials": [
                { "name": "clay", "model": { "kind": "undrained", "unitWeight": 19, "undrainedShearStrength": 12 } },
                { "name": "rock", "model": { "kind": "undrained", "unitWeight": 22, "undrainedShearStrength": strength } },
            ],
            "materialBoundaries": [{ "coordinates": [[0, 5], [40, 5]], "materialName": "rock" }],
        }))
        .unwrap();
        let slope = build_slope(&to_canonical_slope_definition(&def, None).unwrap()).unwrap();
        let o = case_options(0.55, "associated");
        let mut ctx = RunCtx::default();
        let lower = lower_bound(&slope, &o, &mut ctx).unwrap().factor_of_safety;
        let upper = upper_bound(&slope, &o, &mut ctx).unwrap().factor_of_safety;
        println!("rock {strength} kPa: {lower} to {upper}");
        (lower, upper)
    };
    let (_, reference) = bounds(1e3);
    for strength in [1e5, 1e6] {
        let (lower, upper) = bounds(strength);
        assert!(lower < upper, "{strength}: {lower} to {upper}");
        assert!(
            (upper / reference - 1.0).abs() < 2e-4,
            "{strength}: {upper} against {reference}"
        );
    }
}
