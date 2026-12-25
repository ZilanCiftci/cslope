//! The numbers of a definition's geometry must be finite (issue #285).
//! Not a port: TypeScript's engine computed with a NaN or an infinite
//! coordinate where its own checks did not happen to catch it, and gave a
//! factor of safety for another model than the one meant.
//!
//! `build_slope` and `to_canonical_slope_definition` call `check_finite`
//! before anything else, so every way in (the analysis, the finite element
//! summary, the reliability analysis, a `Slope` made from a definition; from
//! Rust, Python and WebAssembly alike) refuses such a value with the JSON
//! pointer `validate` gives it (types/validate_definition.rs).
//!
//! Covered: the outline, the material boundaries, the points of the region
//! assignments, the water table (a level or points), the water lines by id,
//! the water before a rapid drawdown, the waternet's head and reference
//! lines, the loads (position and magnitude), the end points of
//! reinforcement and piles, the prestress of an anchor (which no other check
//! reads), the search limits, the custom surfaces (with
//! their axis), the block search objects, and the same of an earlier stage.
//!
//! Left to the checks that read them: the material models
//! (`validate_material_model`), the capacities, spacing and pullout of
//! reinforcement and piles (`Slope::set_reinforcements`, `set_piles`), the
//! excess pore pressure ratio of a load and the custom circles (`build_slope`,
//! whose error gives the circle's center and radius) and the analysis
//! options (`Slope::update_analysis_options`). A line load's `angle` and
//! `y` that are not finite read as left out (vertical; at the ground), as
//! they did in TypeScript, and stay so.

use crate::error::{EngineError, Result};
use crate::js;
use crate::types::slope_definition::{SlopeDefinition, WaterTableValue};

/// A number of a definition that is not finite.
#[derive(Debug, Clone, PartialEq)]
pub struct NonFinite {
    /// JSON pointer to the value, as `validate` names it.
    pub path: String,
    /// NaN, +∞ or −∞.
    pub value: f64,
}

impl NonFinite {
    /// The error `check_finite` gives.
    pub fn message(&self) -> String {
        format!(
            "The value at {} is {}: it must be a finite number.",
            self.path,
            js::num::to_string(self.value)
        )
    }
}

/// The first number of the definition's geometry that is not finite (see
/// the module comment for what is covered), or None.
pub fn first_non_finite(def: &SlopeDefinition) -> Option<NonFinite> {
    find(def, "")
}

/// An error that names the first number of the definition's geometry that
/// is not finite.
pub fn check_finite(def: &SlopeDefinition) -> Result<()> {
    check_finite_at(def, "")
}

/// `check_finite` for a definition that lies at `prefix` in the caller's
/// document (`/definition` in an analysis document), so that the path is
/// the one `validate` gives for that document.
pub fn check_finite_at(def: &SlopeDefinition, prefix: &str) -> Result<()> {
    match find(def, prefix) {
        Some(found) => Err(EngineError::new(found.message())),
        None => Ok(()),
    }
}

fn number(value: f64, path: impl FnOnce() -> String) -> Option<NonFinite> {
    (!value.is_finite()).then(|| NonFinite {
        path: path(),
        value,
    })
}

fn point(p: &[f64; 2], path: &str) -> Option<NonFinite> {
    (0..2).find_map(|k| number(p[k], || format!("{path}/{k}")))
}

fn points(list: &[[f64; 2]], path: &str) -> Option<NonFinite> {
    list.iter()
        .enumerate()
        // (the path is written only for a point that is not finite)
        .filter(|(_, p)| !(p[0].is_finite() && p[1].is_finite()))
        .find_map(|(i, p)| point(p, &format!("{path}/{i}")))
}

/// The named numbers of entry `i` of a list at `path`.
fn fields(list: &str, i: usize, values: &[(&str, f64)]) -> Option<NonFinite> {
    values
        .iter()
        .find_map(|&(key, v)| number(v, || format!("{list}/{i}/{key}")))
}

fn find(def: &SlopeDefinition, pre: &str) -> Option<NonFinite> {
    let at = |key: &str| format!("{pre}/{key}");
    points(&def.coordinates, &at("coordinates"))
        .or_else(|| {
            def.material_boundaries
                .iter()
                .flatten()
                .enumerate()
                .find_map(|(i, b)| {
                    points(
                        &b.coordinates,
                        &format!("{pre}/materialBoundaries/{i}/coordinates"),
                    )
                })
        })
        .or_else(|| {
            def.region_assignments
                .iter()
                .flatten()
                .enumerate()
                .filter(|(_, a)| !(a.point[0].is_finite() && a.point[1].is_finite()))
                .find_map(|(i, a)| point(&a.point, &format!("{pre}/regionAssignments/{i}/point")))
        })
        .or_else(|| {
            let value = &def.water_table.as_ref()?.value;
            match value {
                WaterTableValue::Level(v) => number(*v, || at("waterTable/value")),
                WaterTableValue::Points(p) => points(p, &at("waterTable/value")),
                WaterTableValue::Other(_) => None,
            }
        })
        .or_else(|| {
            def.water_tables
                .iter()
                .flatten()
                .enumerate()
                .find_map(|(i, t)| {
                    points(
                        &t.coordinates,
                        &format!("{pre}/waterTables/{i}/coordinates"),
                    )
                })
        })
        .or_else(|| {
            points(
                &def.rapid_drawdown.as_ref()?.water_before,
                &at("rapidDrawdown/waterBefore"),
            )
        })
        .or_else(|| {
            let wn = def.waternet.as_ref()?;
            wn.head_lines
                .iter()
                .enumerate()
                .find_map(|(i, h)| {
                    points(&h.points, &format!("{pre}/waternet/headLines/{i}/points"))
                })
                .or_else(|| {
                    wn.reference_lines.iter().enumerate().find_map(|(i, r)| {
                        points(
                            &r.points,
                            &format!("{pre}/waternet/referenceLines/{i}/points"),
                        )
                    })
                })
        })
        .or_else(|| {
            def.udls.iter().flatten().enumerate().find_map(|(i, u)| {
                fields(
                    &at("udls"),
                    i,
                    &[("magnitude", u.magnitude), ("x1", u.x1), ("x2", u.x2)],
                )
            })
        })
        .or_else(|| {
            def.line_loads
                .iter()
                .flatten()
                .enumerate()
                .find_map(|(i, l)| {
                    fields(
                        &at("lineLoads"),
                        i,
                        &[("magnitude", l.magnitude), ("x", l.x)],
                    )
                })
        })
        .or_else(|| {
            def.reinforcements
                .iter()
                .flatten()
                .enumerate()
                .find_map(|(i, r)| {
                    fields(
                        &at("reinforcements"),
                        i,
                        &[
                            ("x1", r.x1),
                            ("y1", r.y1),
                            ("x2", r.x2),
                            ("y2", r.y2),
                            ("prestress", r.prestress.unwrap_or(0.0)),
                        ],
                    )
                })
        })
        .or_else(|| {
            def.piles.iter().flatten().enumerate().find_map(|(i, p)| {
                fields(
                    &at("piles"),
                    i,
                    &[("x1", p.x1), ("y1", p.y1), ("x2", p.x2), ("y2", p.y2)],
                )
            })
        })
        .or_else(|| {
            let l = def.analysis_limits.as_ref()?;
            [
                ("entryLeftX", l.entry_left_x),
                ("entryRightX", l.entry_right_x),
                ("exitLeftX", l.exit_left_x),
                ("exitRightX", l.exit_right_x),
            ]
            .iter()
            .find_map(|&(key, v)| number(v, || format!("{pre}/analysisLimits/{key}")))
        })
        .or_else(|| {
            def.custom_surfaces
                .iter()
                .flatten()
                .enumerate()
                .find_map(|(i, s)| {
                    points(&s.points, &format!("{pre}/customSurfaces/{i}/points")).or_else(|| {
                        point(s.axis.as_ref()?, &format!("{pre}/customSurfaces/{i}/axis"))
                    })
                })
        })
        .or_else(|| {
            def.block_search_objects
                .iter()
                .flatten()
                .enumerate()
                .find_map(|(i, o)| {
                    points(&o.points, &format!("{pre}/blockSearchObjects/{i}/points"))
                })
        })
        .or_else(|| find(def.earlier_stage.as_deref()?, &at("earlierStage")))
}
