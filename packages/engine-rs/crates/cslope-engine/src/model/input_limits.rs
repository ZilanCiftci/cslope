//! Input that is hardly meant, and options the engine changed: what
//! `validate` and the result say about them. Not a port.
//!
//! The rule (decided 2026-12-26, DECISIONS.md): a value an old project file
//! may hold gives a warning and is used as before; one that no project file
//! can hold is refused, by the check that reads it. Every limit lies well
//! outside any realistic model.

use crate::error::{EngineError, Result};
use crate::fem::model::polygon_area;
use crate::js::num::to_string as num;
use crate::model::slope::{AnalysisOptionsPatch, Slope};
use crate::types::material_models::MaterialModel;
use crate::types::slope_definition::{material_model_of, SlopeDefinition, WaterTableValue};
use crate::types::{FemAnalysisSettings, InitialStress};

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
            num(crate::js::math::round(used * 1000.0) / 1000.0)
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
            modifier_notes(&m.modifier_function, "Modifier function", &mut out);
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

/// A coordinate beyond this (m) costs digits: up to 1e7 m the factors of the
/// verification problems keep within 0.2 %, at 1e9 m they move by up to
/// 1.2 %, at 1e12 m they are wrong. National grids reach about 1e7 m; one
/// read in millimetres is beyond.
pub const FAR_COORDINATE: f64 = 1e8;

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
    let far = def
        .coordinates
        .iter()
        .flatten()
        .fold(0.0, |m, v| crate::js::math::max(m, v.abs()));
    if far > FAR_COORDINATE {
        notes.push(InputNote {
            path: format!("{pre}/coordinates"),
            message: format!(
                "{say}The model's coordinates reach {far:.3e} m from the origin: beyond {FAR_COORDINATE:.0e} m the factor of safety loses digits. Check the unit (metres), or move the model closer to the origin."
            ),
        });
    }
    // A horizontal force far below the model gives any moment.
    let base = def
        .coordinates
        .iter()
        .map(|p| p[1])
        .fold(f64::INFINITY, crate::js::math::min);
    for (i, l) in def.line_loads.iter().flatten().enumerate() {
        let inclined = l.angle.is_some_and(|a| a.is_finite() && a != 0.0);
        if let Some(y) =
            l.y.filter(|y| inclined && y.is_finite() && *y < base - 1e-6 * (1.0 + base.abs()))
        {
            notes.push(InputNote {
                path: format!("{pre}/lineLoads/{i}/y"),
                message: format!(
                    "{say}Line load {} acts at y = {}, below the model's base (y = {}): the moment of its horizontal part is taken from that point. Leave y out for a load on the ground.",
                    i + 1,
                    num(y),
                    num(base)
                ),
            });
        }
    }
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

/// The most loads of a definition (distributed and line loads each): one
/// takes about 22 kB, so 200 000 ended the process for want of memory.
pub const MAX_LOADS: usize = 50_000;
/// The most points of one line (the outline, a boundary, a water line):
/// 100 000 take a minute or more.
pub const MAX_LINE_POINTS: usize = 100_000;
/// The most materials, boundaries and water lines of a definition.
pub const MAX_PARTS: usize = 10_000;
/// The most reinforcement elements, and piles.
pub const MAX_ELEMENTS: usize = 50_000;
/// The most custom circles, custom surfaces and region assignments.
pub const MAX_SURFACES: usize = 200_000;

/// The first list of a definition with more entries than can be analysed
/// (an outline of 2 000 000 points never ended), as an error at its path.
/// The largest verification problem has 142 points and 21 loads.
pub fn too_many(def: &SlopeDefinition) -> Option<InputNote> {
    fn len<T>(v: &Option<Vec<T>>) -> usize {
        v.as_ref().map_or(0, Vec::len)
    }
    let mut lists: Vec<(String, usize, usize)> = vec![
        (
            "/coordinates".into(),
            def.coordinates.len(),
            MAX_LINE_POINTS,
        ),
        ("/materials".into(), def.materials.len(), MAX_PARTS),
        (
            "/materialBoundaries".into(),
            len(&def.material_boundaries),
            MAX_PARTS,
        ),
        ("/waterTables".into(), len(&def.water_tables), MAX_PARTS),
        ("/udls".into(), len(&def.udls), MAX_LOADS),
        ("/lineLoads".into(), len(&def.line_loads), MAX_LOADS),
        (
            "/reinforcements".into(),
            len(&def.reinforcements),
            MAX_ELEMENTS,
        ),
        ("/piles".into(), len(&def.piles), MAX_ELEMENTS),
        (
            "/regionAssignments".into(),
            len(&def.region_assignments),
            MAX_SURFACES,
        ),
        (
            "/customSearchPlanes".into(),
            len(&def.custom_search_planes),
            MAX_SURFACES,
        ),
        (
            "/customSurfaces".into(),
            len(&def.custom_surfaces),
            MAX_SURFACES,
        ),
    ];
    // (the lines of a list only where the list itself is not too long)
    if let Some(WaterTableValue::Points(p)) = def.water_table.as_ref().map(|w| &w.value) {
        lists.push(("/waterTable/value".into(), p.len(), MAX_LINE_POINTS));
    }
    if let Some(rd) = &def.rapid_drawdown {
        lists.push((
            "/rapidDrawdown/waterBefore".into(),
            rd.water_before.len(),
            MAX_LINE_POINTS,
        ));
    }
    let over = |(_, n, most): &(String, usize, usize)| n > most;
    let found = lists.into_iter().find(over).or_else(|| {
        let boundaries = def.material_boundaries.iter().flatten().enumerate();
        let tables = def.water_tables.iter().flatten().enumerate();
        boundaries
            .map(|(i, b)| {
                (
                    format!("/materialBoundaries/{i}/coordinates"),
                    &b.coordinates,
                )
            })
            .chain(tables.map(|(i, w)| (format!("/waterTables/{i}/coordinates"), &w.coordinates)))
            .map(|(path, c)| (path, c.len(), MAX_LINE_POINTS))
            .find(over)
    });
    if let Some((path, n, most)) = found {
        let what = path.trim_start_matches('/').to_string();
        return Some(InputNote {
            path,
            message: format!("{what} has {n} entries: at most {most} can be analyzed."),
        });
    }
    let stage = too_many(def.earlier_stage.as_deref()?)?;
    Some(InputNote {
        path: format!("/earlierStage{}", stage.path),
        message: format!("Earlier stage: {}", stage.message),
    })
}

/// Expected elements of a mesh (about 2.5 · area / size²) above which the
/// finite element analysis is refused: 200 000 took more than 1.5 GB and no
/// result within a minute.
pub const MAX_FEM_ELEMENTS: f64 = 250_000.0;
/// Expected elements that are named: 50 000 give no result within a minute.
pub const FEM_ELEMENTS_NOTED: f64 = 50_000.0;
/// An element size above this share of the model's height is named (the
/// default is a twentieth).
pub const COARSE_SHARE: f64 = 0.5;
/// The largest Poisson's ratio of the finite element analysis: at 0.499 the
/// factor of safety fell from 1.61 to 0.42 without a warning (locking).
/// The app takes up to 0.49.
pub const MAX_POISSONS_RATIO: f64 = 0.495;
/// The largest K0 (the app's).
pub const MAX_K0: f64 = 5.0;
/// An original ground level this many model heights above the model is named.
pub const GROUND_LEVEL_HEIGHTS: f64 = 10.0;
/// The largest height of the original ground level above the model (m): the
/// analysis takes longer the higher it is, and never ended at 1e7 m.
pub const MAX_OVERBURDEN: f64 = 1e5;

fn expected_elements(area: f64, size: f64) -> f64 {
    2.5 * area / (size * size)
}

/// Refuses an element size that gives more elements than can be analysed.
pub fn check_element_size(size: f64, area: f64) -> Result<()> {
    let n = expected_elements(area, size);
    if n <= MAX_FEM_ELEMENTS {
        return Ok(());
    }
    Err(EngineError::range(format!(
        "The element size (elementSize) {} m gives about {n:.1e} elements: at most {} can be analyzed. Choose at least {:.2} m.",
        num(size),
        num(MAX_FEM_ELEMENTS),
        // (rounded up)
        ((2.5 * area / MAX_FEM_ELEMENTS).sqrt() * 100.0).ceil() / 100.0
    )))
}

/// Refuses an original ground level too far above the model.
pub fn check_original_ground_level(level: f64, top: f64) -> Result<()> {
    if level - top <= MAX_OVERBURDEN {
        return Ok(());
    }
    Err(EngineError::range(format!(
        "The original ground level (originalGroundLevel) {} m is more than {} m above the model.",
        num(level),
        num(MAX_OVERBURDEN)
    )))
}

/// What the finite element settings mean for this model: the error that
/// stops the analysis, or the values that are used but hardly meant. The
/// paths are those of the settings.
pub fn fem_notes(
    outline: &[[f64; 2]],
    fem: &FemAnalysisSettings,
) -> std::result::Result<Vec<InputNote>, InputNote> {
    let x: Vec<f64> = outline.iter().map(|p| p[0]).collect();
    let y: Vec<f64> = outline.iter().map(|p| p[1]).collect();
    let (base, top) = (crate::js::math::min_of(&y), crate::js::math::max_of(&y));
    let height = top - base;
    let note = |key: &str, message: String| InputNote {
        path: format!("/{key}"),
        message,
    };
    let mut notes = Vec::new();
    if let Some(h) = fem.element_size {
        let area = polygon_area(&x, &y).abs();
        check_element_size(h, area).map_err(|e| note("elementSize", e.message))?;
        let n = expected_elements(area, h);
        if n > FEM_ELEMENTS_NOTED {
            notes.push(note(
                "elementSize",
                format!(
                    "The element size {} m gives about {n:.1e} elements: the analysis may take very long.",
                    num(h)
                ),
            ));
        }
        if h > COARSE_SHARE * height {
            notes.push(note(
                "elementSize",
                format!(
                    "The element size {} m is more than half the model's height ({} m): the mesh is too coarse for a reliable factor of safety.",
                    num(h),
                    num(height)
                ),
            ));
        }
    }
    let psi = fem.dilation_angle;
    if !(0.0..=60.0).contains(&psi) {
        notes.push(note(
            "dilationAngle",
            format!(
                "The dilation angle {}° is outside 0° to 60°: check that it is meant.",
                num(psi)
            ),
        ));
    }
    let k0 = fem.initial_stress == Some(InitialStress::K0);
    if let Some(level) = fem.original_ground_level.flatten().filter(|_| k0) {
        check_original_ground_level(level, top)
            .map_err(|e| note("originalGroundLevel", e.message))?;
        if level - top > GROUND_LEVEL_HEIGHTS * height {
            notes.push(note(
                "originalGroundLevel",
                format!(
                    "The original ground level {} m is more than {} times the model's height above the ground (highest point {} m): check that it is an elevation in metres.",
                    num(level),
                    num(GROUND_LEVEL_HEIGHTS),
                    num(top)
                ),
            ));
        }
    }
    Ok(notes)
}
