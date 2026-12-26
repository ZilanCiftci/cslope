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
use crate::types::material_models::MaterialModel;
use crate::types::slope_definition::{material_model_of, SlopeDefinition};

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

/// SHANSEP exponents outside this are worth a note (measured ones are 0.7
/// to 1).
pub const SHANSEP_EXPONENT_NOTED: [f64; 2] = [0.0, 1.5];

/// The largest unit weight of a spatial data point without a note (kN/m³):
/// the limit the other models have.
const UNIT_WEIGHT_NOTED: f64 = 500.0;

/// What is said of a material model that is valid but hardly meant.
pub fn material_model_notes(model: &MaterialModel) -> Vec<String> {
    let mut out = Vec::new();
    match model {
        MaterialModel::AnisotropicFunction(m) => {
            modifier_notes(&m.modifier_function, "Modifier function", &mut out)
        }
        MaterialModel::SpatialMohrCoulomb(m) => {
            for (i, p) in m.data_points.iter().enumerate() {
                if p[3] >= 90.0 {
                    out.push(format!(
                        "Data point {}: the friction angle (φ) is {}°, a value below 90° is meant to be given.",
                        i + 1,
                        num(p[3])
                    ));
                }
                if p[4] > UNIT_WEIGHT_NOTED {
                    out.push(format!(
                        "Data point {}: the unit weight (γ) is {} kN/m³, more than any soil's. Check the unit.",
                        i + 1,
                        num(p[4])
                    ));
                }
            }
        }
        MaterialModel::Shansep(m) => {
            let [lo, hi] = SHANSEP_EXPONENT_NOTED;
            if let Some(e) = m.exponent.filter(|e| *e < lo || *e > hi) {
                out.push(format!(
                    "The SHANSEP exponent m is {}: measured values are 0.7 to 1. Check the value.",
                    num(e)
                ));
            }
            for (i, p) in m.ocr_by_elevation.iter().flatten().enumerate() {
                if p[1] <= 0.0 {
                    out.push(format!(
                        "OCR against elevation, point {}: the OCR is {}, a value above 0 is meant to be given.",
                        i + 1,
                        num(p[1])
                    ));
                }
            }
            for (i, p) in m.su_by_stress.iter().flatten().enumerate() {
                for (what, v) in [("stress", p[0]), ("strength", p[1])] {
                    if v < 0.0 {
                        out.push(format!(
                            "Su against σ′v, point {}: the {what} is negative ({} kPa).",
                            i + 1,
                            num(v)
                        ));
                    }
                }
            }
        }
        _ => {}
    }
    if let Some(a) = model.anisotropy() {
        modifier_notes(a, "Anisotropy", &mut out);
    }
    if let Some(above) = model.above_water() {
        out.extend(
            material_model_notes(above)
                .into_iter()
                .map(|n| format!("Above the water: {n}")),
        );
    }
    out
}

/// A function of the base inclination α: a base lies within ±90°, and the
/// strength reads the points sorted by angle.
fn modifier_notes(points: &[[f64; 2]], what: &str, out: &mut Vec<String>) {
    if let Some(i) = points.iter().position(|p| p[0].abs() > 90.0) {
        out.push(format!(
            "{what}, point {}: the angle is {}°, but a slip surface's inclination lies within −90° to 90°.",
            i + 1,
            num(points[i][0])
        ));
    }
    if points.windows(2).any(|w| w[1][0] < w[0][0]) {
        out.push(format!(
            "{what}: the angles do not increase from point to point; the points are sorted by angle."
        ));
    }
    let same = |p: &[f64; 2], q: &[f64; 2]| p[0] == q[0] && p[1] != q[1];
    if let Some(p) = points
        .iter()
        .enumerate()
        .find_map(|(i, p)| points[..i].iter().any(|q| same(p, q)).then_some(p))
    {
        out.push(format!(
            "{what}: two points have the angle {}° with different factors.",
            num(p[0])
        ));
    }
}

/// Values of a definition that are used as given but hardly meant, the
/// earlier stage's included. The messages hold for the model as given and
/// for its canonical (mirrored) form.
pub fn definition_notes(def: &SlopeDefinition) -> Vec<InputNote> {
    let mut notes = Vec::new();
    collect(def, "", "", &mut notes);
    if let Some(stage) = def.earlier_stage.as_deref() {
        collect(stage, "/earlierStage", "Earlier stage: ", &mut notes);
    }
    notes
}

fn collect(def: &SlopeDefinition, pre: &str, say: &str, notes: &mut Vec<InputNote>) {
    for (i, m) in def.materials.iter().enumerate() {
        let Ok(model) = material_model_of(m) else {
            continue;
        };
        for n in material_model_notes(&model) {
            notes.push(InputNote {
                path: format!("{pre}/materials/{i}/model"),
                message: format!("{say}Material \"{}\": {n}", m.name),
            });
        }
    }
}
