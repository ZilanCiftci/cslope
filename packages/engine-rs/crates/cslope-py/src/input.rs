//! What `validate` calls an error is refused before an analysis (decided
//! 2026-12-26, DECISIONS.md): the engine reads its input leniently, so a
//! misspelt water table mode ran without the water. Python only: the app
//! and the browser analyse half-built models, and old project files open as
//! before.

use crate::errors::to_py;
use crate::run::{from_py, interruptible};
use cslope_engine::error::Result as EngineResult;
use cslope_engine::types::validate_definition::{validate, validate_options, Issue, Severity};
use pyo3::prelude::*;
use serde_json::Value;

/// The counts the engine holds to a range, and runs with when they are not
/// whole numbers: `validate` reports them, the result names a value used that
/// is another, and the run is not stopped.
const COUNTS: [&str; 4] = [
    "/options/slices",
    "/options/iterations",
    "/options/refinedIterations",
    "/options/maxIterations",
];

/// A region without a material takes the first one: `model_to_definition`
/// gives such definitions of project files the app opens and runs, so they
/// still run (whether to refuse them too is not decided, 2026-12-26).
const FIRST_MATERIAL: [&str; 2] = ["unassigned-region", "missing-region-assignments"];

/// Whether an issue stops the run; `options` as the engine reads them.
fn stops(i: &Issue, options: Option<&Value>) -> bool {
    let count = || {
        let key = i.path.strip_prefix("/options")?;
        COUNTS.contains(&i.path.as_str()).then_some(())?;
        options?.pointer(key)?.as_f64()
    };
    // (maxIterations out of range is what the engine refuses)
    let runs = match i.code.as_str() {
        "range" => i.path != "/options/maxIterations" && count().is_some(),
        "type" => count().is_some(),
        code => FIRST_MATERIAL.contains(&code),
    };
    i.severity == Severity::Error && !runs
}

/// `cslope.InvalidDefinition` (a ValueError) with the errors.
fn invalid(py: Python<'_>, errors: Vec<Issue>) -> PyErr {
    let make = || -> PyResult<PyErr> {
        let issues = crate::run::to_py(py, &errors)?;
        let e = py
            .import("cslope.build")?
            .getattr("InvalidDefinition")?
            .call1((issues,))?;
        Ok(PyErr::from_value(e))
    };
    make().unwrap_or_else(|e| e)
}

/// Refuse a definition (or a document) and its options when they have
/// errors. `engine` is what the engine itself says of the input: where it
/// refuses, its own error is raised, as before the validation was asked.
pub fn refuse_errors(
    definition: &Bound<'_, PyAny>,
    options: Option<&Bound<'_, PyAny>>,
    engine: impl FnOnce() -> EngineResult<()>,
) -> PyResult<()> {
    let options = match options {
        Some(o) if !o.is_none() => Some(from_py::<Value>(o, "analysis options")?),
        _ => None,
    };
    refuse_errors_with(definition, options, engine, |_| {})
}

/// `refuse_errors` of finite element settings: their errors are named under
/// `/settings`.
pub fn refuse_fem_errors(
    definition: &Bound<'_, PyAny>,
    settings: &Bound<'_, PyAny>,
    engine: impl FnOnce() -> EngineResult<()>,
) -> PyResult<()> {
    let settings: Value = from_py(settings, "finite element settings")?;
    let options = serde_json::json!({ "fem": settings });
    refuse_errors_with(definition, Some(options), engine, |i| {
        if let Some(rest) = i.path.strip_prefix("/options/fem") {
            i.path = format!("/settings{rest}");
        }
    })
}

fn refuse_errors_with(
    definition: &Bound<'_, PyAny>,
    options: Option<Value>,
    engine: impl FnOnce() -> EngineResult<()>,
    rename: impl Fn(&mut Issue),
) -> PyResult<()> {
    let v: Value = from_py(definition, "slope definition")?;
    // (the validation divides the model into regions: Ctrl-C stops it)
    let mut errors = interruptible(|| validate(&v, options.as_ref()))?;
    // (a document carries its options)
    let given = options.as_ref().or_else(|| v.get("options"));
    errors.retain(|i| stops(i, given));
    if errors.is_empty() {
        return Ok(());
    }
    interruptible(engine)?.map_err(to_py)?;
    errors.iter_mut().for_each(rename);
    Err(invalid(definition.py(), errors))
}

/// `refuse_errors` of options alone (`Slope.update_analysis_options`).
pub fn refuse_option_errors(
    options: &Bound<'_, PyAny>,
    engine: impl FnOnce() -> EngineResult<()>,
) -> PyResult<()> {
    let v: Value = from_py(options, "analysis options")?;
    let mut errors = validate_options(&v);
    errors.retain(|i| stops(i, Some(&v)));
    if errors.is_empty() {
        return Ok(());
    }
    engine().map_err(to_py)?;
    Err(invalid(options.py(), errors))
}
