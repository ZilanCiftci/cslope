//! Input that is hardly meant, and options the engine changed: what
//! `validate` and the result say about them. Not a port.
//!
//! The rule (decided 2026-12-26, DECISIONS.md): a value an old project file
//! may hold gives a warning and is used as before; one that no project file
//! can hold is refused, by the check that reads it. Every limit lies well
//! outside any realistic model.

use crate::error::{EngineError, Result};
use crate::js::num::to_string as num;
use crate::model::slope::{AnalysisOptionsPatch, Slope};

/// A value worth a second look: where it is and what is said of it.
#[derive(Debug, Clone, PartialEq)]
pub struct InputNote {
    /// JSON pointer from the definition (or the options).
    pub path: String,
    pub message: String,
}

/// `maxIterations` above this is worth a note (the default is 15; with 1000
/// a surface that never converges takes milliseconds).
pub const MAX_ITERATIONS_NOTED: f64 = 1000.0;

/// The tolerance of the factor of safety. Below the lower end rounding
/// decides and an iteration need not end; from 0.05 to 0.5 the first
/// accepted iterate is the answer already. Project files hold 0.001 to 0.1.
pub const TOLERANCE_RANGE: [f64; 2] = [1e-12, 0.5];

/// The smallest tolerance a project file can hold: with a smaller one more
/// than `MAX_ITERATIONS_NOTED` iterations are refused (Morgenstern-Price
/// with 1e-300 and 100 000 iterations did not end in 2 minutes).
const FILE_TOLERANCE: f64 = 0.001;

/// Refuses a tolerance outside its range, and a large `maxIterations` with a
/// tolerance no project file holds.
pub fn check_tolerance(tolerance: f64, max_iterations: f64) -> Result<()> {
    let [lo, hi] = TOLERANCE_RANGE;
    if !(lo..=hi).contains(&tolerance) {
        return Err(EngineError::new(format!(
            "Analysis option tolerance must be between {} and {}, not {}.",
            num(lo),
            num(hi),
            num(tolerance)
        )));
    }
    if tolerance < FILE_TOLERANCE && max_iterations > MAX_ITERATIONS_NOTED {
        return Err(EngineError::new(format!(
            "Analysis option maxIterations must be at most {} with a tolerance below {}, not {}.",
            num(MAX_ITERATIONS_NOTED),
            num(FILE_TOLERANCE),
            num(max_iterations)
        )));
    }
    Ok(())
}

/// Partial factors outside this are worth a note (a mistyped decimal point:
/// design codes use 1.0 to about 2). The factor on variable loads has no
/// lower limit: a small one leaves a favourable load out.
pub const PARTIAL_FACTORS_NOTED: [f64; 2] = [0.2, 10.0];

/// Options that are taken as given but hardly meant.
pub fn option_notes(o: &AnalysisOptionsPatch) -> Vec<InputNote> {
    let mut notes = Vec::new();
    if let Some(m) = o.max_iterations.filter(|m| *m > MAX_ITERATIONS_NOTED) {
        notes.push(InputNote {
            path: "/maxIterations".into(),
            message: format!(
                "maxIterations is {}: more than {} iterations for a surface is seldom meant (the default is 15) and can take very long.",
                num(m),
                num(MAX_ITERATIONS_NOTED)
            ),
        });
    }
    if let Some(Some(f)) = &o.partial_factors {
        let [lo, hi] = PARTIAL_FACTORS_NOTED;
        for (key, v, lo) in [
            ("cu", f.cu, lo),
            ("cohesion", f.cohesion, lo),
            ("tanPhi", f.tan_phi, lo),
            ("variableLoad", f.variable_load, 0.0),
        ] {
            if v < lo || v > hi {
                notes.push(InputNote {
                    path: format!("/partialFactors/{key}"),
                    message: format!(
                        "The partial factor {key} is {}: design codes use 1 to about 2. Check the value.",
                        num(v)
                    ),
                });
            }
        }
    }
    notes
}

/// A count held to its range: what was asked for and what is used.
pub fn clamped_message(key: &str, asked: f64, used: f64) -> String {
    format!(
        "{key} is {}, outside its range: the analysis ran with {}.",
        num(asked),
        num(used)
    )
}

/// The options given that the slope holds to a range, with the value used.
pub fn clamped_options(slope: &Slope) -> Vec<String> {
    let given = slope.options_given();
    let mut out = Vec::new();
    for (key, asked, used) in [
        (
            "slices",
            given.slices.map(crate::js::math::round),
            slope.slice_count(),
        ),
        ("iterations", given.iterations, slope.iterations()),
        (
            "refinedIterations",
            given.refined_iterations,
            slope.refined_iterations(),
        ),
        (
            "maxIterations",
            given.max_iterations,
            slope.max_iterations(),
        ),
    ] {
        if let Some(asked) = asked.filter(|a| *a != used) {
            out.push(clamped_message(key, asked, used));
        }
    }
    let used = slope.min_failure_distance();
    if let Some(asked) = given.min_failure_dist.filter(|a| *a > used) {
        out.push(format!(
            "The minimum entry–exit distance {} m is longer than 0.9 × the length of the ground: the analysis ran with {} m.",
            num(asked),
            num((used * 1000.0).round() / 1000.0)
        ));
    }
    out
}
