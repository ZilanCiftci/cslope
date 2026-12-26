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
use crate::model::slope::{AnalysisOptionsPatch, Slope, MIN_MAX_ITERATIONS};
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

/// `maxIterations` below what the solvers need, for `validate` (its schema
/// has no range for it; the result names it with the other counts).
pub fn max_iterations_note(o: &AnalysisOptionsPatch) -> Option<InputNote> {
    let asked = o.max_iterations.filter(|m| *m < MIN_MAX_ITERATIONS)?;
    Some(InputNote {
        path: "/maxIterations".into(),
        message: clamped_message(MAX_ITERATIONS, asked, MIN_MAX_ITERATIONS)?,
    })
}

/// Options that are taken as given but hardly meant.
pub fn option_notes(o: &AnalysisOptionsPatch) -> Vec<InputNote> {
    let mut notes = Vec::new();
    if let Some(m) = o.max_iterations.filter(|m| *m > MAX_ITERATIONS_NOTED) {
        notes.push(InputNote {
            path: "/maxIterations".into(),
            message: format!(
                "{MAX_ITERATIONS}: {} is more than {} for a surface, which is seldom meant (the default is 15) and can take very long.",
                num(m),
                num(MAX_ITERATIONS_NOTED)
            ),
        });
    }
    if let Some(Some(f)) = &o.partial_factors {
        let [lo, hi] = PARTIAL_FACTORS_NOTED;
        for (key, label, v, lo) in [
            ("cu", "γcu", f.cu, lo),
            ("cohesion", "γc'", f.cohesion, lo),
            ("tanPhi", "γφ'", f.tan_phi, lo),
            ("variableLoad", "γQ", f.variable_load, 0.0),
        ] {
            if v < lo || v > hi {
                notes.push(InputNote {
                    path: format!("/partialFactors/{key}"),
                    message: format!(
                        "The partial factor {label} is {}: design codes use 1 to about 2. Check the value.",
                        num(v)
                    ),
                });
            }
        }
    }
    notes
}

/// The options as the analysis options window names them (the last one is
/// not in the window; the assistant calls it so).
const SLICES: &str = "Slices";
const ITERATIONS: &str = "Iterations";
const REFINED_ITERATIONS: &str = "Refined iterations";
const MAX_ITERATIONS: &str = "Maximum iterations";

/// A count used with another value than the one asked for (rounded, or held
/// to its range), with both values; None when it is used as asked.
pub fn clamped_message(label: &str, asked: f64, used: f64) -> Option<String> {
    if asked == used {
        return None;
    }
    let why = if crate::js::math::round(asked) == used {
        "not a whole number"
    } else {
        "outside its range"
    };
    Some(format!(
        "{label}: {} is {why}; {} is used instead.",
        num(asked),
        num(used)
    ))
}

/// The options given that the slope uses with another value.
pub fn clamped_options(slope: &Slope) -> Vec<String> {
    let given = slope.options_given();
    let mut out: Vec<String> = [
        (SLICES, given.slices, slope.slice_count()),
        (ITERATIONS, given.iterations, slope.iterations()),
        (
            REFINED_ITERATIONS,
            given.refined_iterations,
            slope.refined_iterations(),
        ),
        (MAX_ITERATIONS, given.max_iterations, slope.max_iterations()),
    ]
    .into_iter()
    .filter_map(|(label, asked, used)| clamped_message(label, asked?, used))
    .collect();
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
/// The most points of one line (the outline, a boundary, a water line, a
/// line of the waternet, a custom surface):
/// 100 000 take a minute or more.
pub const MAX_LINE_POINTS: usize = 100_000;
/// The most materials, boundaries, water lines and lines of the waternet.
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
    if let Some(w) = &def.waternet {
        lists.push(("/waternet/headLines".into(), w.head_lines.len(), MAX_PARTS));
        lists.push((
            "/waternet/referenceLines".into(),
            w.reference_lines.len(),
            MAX_PARTS,
        ));
    }
    let over = |(_, n, most): &(String, usize, usize)| n > most;
    let found = lists.into_iter().find(over).or_else(|| {
        let boundaries = def.material_boundaries.iter().flatten();
        let tables = def.water_tables.iter().flatten();
        let heads = def.waternet.iter().flat_map(|w| &w.head_lines);
        let references = def.waternet.iter().flat_map(|w| &w.reference_lines);
        let surfaces = def.custom_surfaces.iter().flatten();
        let boundaries = boundaries.map(|b| b.coordinates.len()).enumerate();
        let tables = tables.map(|w| w.coordinates.len()).enumerate();
        let heads = heads.map(|h| h.points.len()).enumerate();
        let references = references.map(|r| r.points.len()).enumerate();
        let surfaces = surfaces.map(|s| s.points.len()).enumerate();
        (boundaries.map(|(i, n)| (format!("/materialBoundaries/{i}/coordinates"), n)))
            .chain(tables.map(|(i, n)| (format!("/waterTables/{i}/coordinates"), n)))
            .chain(heads.map(|(i, n)| (format!("/waternet/headLines/{i}/points"), n)))
            .chain(references.map(|(i, n)| (format!("/waternet/referenceLines/{i}/points"), n)))
            .chain(surfaces.map(|(i, n)| (format!("/customSurfaces/{i}/points"), n)))
            .map(|(path, n)| (path, n, MAX_LINE_POINTS))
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
/// finite element analysis is refused. The mesher stops at 60 000 vertices,
/// about 115 000 elements, so such a size is never reached; with a size of
/// 0.08 m on a 50 m wide slope (200 000 expected) there was no result in 10
/// minutes. With the default size a model 2000 times as long as it is high
/// (1.5 million expected) still ran in 3 minutes, so it is not refused.
pub const MAX_FEM_ELEMENTS: f64 = 2_000_000.0;
/// Expected elements that are named: they take a minute or more.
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
/// The most refinements of the mesh (the app's).
pub const MAX_REFINEMENTS: f64 = 3.0;
/// An original ground level this many model heights above the model is named.
pub const GROUND_LEVEL_HEIGHTS: f64 = 10.0;
/// The largest height of the original ground level above the model (m): the
/// analysis takes longer the higher it is, and never ended at 1e7 m.
pub const MAX_OVERBURDEN: f64 = 1e5;

fn expected_elements(area: f64, size: f64) -> f64 {
    2.5 * area / (size * size)
}

/// The element size used when none is given: a twentieth of the height.
pub fn default_element_size(height: f64) -> f64 {
    height / 20.0
}

/// The element size as the messages name it.
fn element_size_text(given: Option<f64>, height: f64) -> String {
    match given {
        Some(h) => format!("The element size (elementSize) {} m", num(h)),
        None => format!(
            "The default element size, a twentieth of the model's height ({} m),",
            num(default_element_size(height))
        ),
    }
}

/// Refuses an element size, given or the default, that gives more elements
/// than can be analysed.
pub fn check_element_size(given: Option<f64>, area: f64, height: f64) -> Result<()> {
    let n = expected_elements(area, given.unwrap_or(default_element_size(height)));
    // (a model of no height is the mesher's to refuse)
    if height <= 0.0 || n <= MAX_FEM_ELEMENTS {
        return Ok(());
    }
    Err(EngineError::range(format!(
        "{} gives about {n:.1e} elements: at most {} can be analyzed. Choose at least {:.2} m.",
        element_size_text(given, height),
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
    let area = polygon_area(&x, &y).abs();
    let size = fem.element_size;
    check_element_size(size, area, height).map_err(|e| note("elementSize", e.message))?;
    let n = expected_elements(area, size.unwrap_or(default_element_size(height)));
    if n > FEM_ELEMENTS_NOTED {
        notes.push(note(
            "elementSize",
            format!(
                "{} gives about {n:.1e} elements: the analysis may take minutes or more.",
                element_size_text(size, height)
            ),
        ));
    }
    if let Some(h) = size {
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
