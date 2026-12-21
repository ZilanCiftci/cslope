//! The result sheet as PDF (issue #223): the app's own PDF drawing
//! (packages/desktop/src/features/pdf), bundled into one script
//! (sheet/sheet.js, built by packages/render/scripts/build.ts) and run here
//! in QuickJS, so that the library draws exactly the app's sheet.
//!
//! The drawing calls the engine for a few geometry functions; in the app
//! they are the WebAssembly exports, here the same Rust functions,
//! registered as `cslopeGeometry` (packages/render/src/geometry.ts names
//! them). JavaScript's transcendental functions (`Math.sin`, ...) are the
//! engine's too (`cslope_engine::js::math`, the libm crate, as in
//! WebAssembly), not the platform's C library, so that a sheet prints the
//! same numbers on every platform.
//!
//! One JavaScript runtime per thread, made on the first call and kept.

use cslope_engine::js::math;
use cslope_engine::math::{calculate_polygon_area, get_y_at_x_strict, is_point_in_polygon};
use cslope_engine::model::geometry_ops::{polygonize_regions, Pt};
use cslope_engine::types::{suction_angle, MaterialModel};
use pyo3::exceptions::{PyRuntimeError, PyTypeError, PyValueError};
use pyo3::prelude::*;
use pyo3::types::{PyBool, PyBytes, PyDict, PyFloat, PyInt, PyList, PyString, PyTuple};
use rquickjs::prelude::{Coerced, Rest};
use rquickjs::{Array, CatchResultExt, Context, Ctx, Exception, Function, Object, Runtime, Value};
use std::cell::RefCell;

/// The bundle of the drawing (committed; packages/render/scripts/build.ts).
const SHEET_JS: &str = include_str!("../sheet/sheet.js");

/// Memory the drawing may use (a sheet takes a few tens of MB).
const MEMORY_LIMIT: usize = 1 << 30;

/// A JavaScript runtime with the drawing loaded.
type Sheet = (Runtime, Context);

thread_local! {
    static SHEET: RefCell<Option<Sheet>> = const { RefCell::new(None) };
}

fn js_error(what: &str, e: impl std::fmt::Display) -> PyErr {
    PyRuntimeError::new_err(format!("{what}: {e}"))
}

/// A Python value (the JSON types) as a JavaScript value.
fn to_js<'js>(ctx: &Ctx<'js>, v: &Bound<'_, PyAny>) -> PyResult<Value<'js>> {
    let err = |e: rquickjs::Error| js_error("Passing the model to the drawing failed", e);
    if v.is_none() {
        return Ok(Value::new_null(ctx.clone()));
    }
    if let Ok(b) = v.cast::<PyBool>() {
        return Ok(Value::new_bool(ctx.clone(), b.is_true()));
    }
    if v.is_instance_of::<PyInt>() {
        if let Ok(i) = v.extract::<i32>() {
            return Ok(Value::new_int(ctx.clone(), i));
        }
        let f: f64 = v.extract()?;
        return Ok(Value::new_float(ctx.clone(), f));
    }
    if let Ok(f) = v.cast::<PyFloat>() {
        return Ok(Value::new_float(ctx.clone(), f.value()));
    }
    if let Ok(s) = v.cast::<PyString>() {
        let s = rquickjs::String::from_str(ctx.clone(), s.to_str()?).map_err(err)?;
        return Ok(s.into_value());
    }
    if let Ok(d) = v.cast::<PyDict>() {
        let o = Object::new(ctx.clone()).map_err(err)?;
        for (k, item) in d.iter() {
            let key: String = k.extract().map_err(|_| {
                PyTypeError::new_err("The sheet's input has a key that is not a string")
            })?;
            o.set(key, to_js(ctx, &item)?).map_err(err)?;
        }
        return Ok(o.into_value());
    }
    if v.is_instance_of::<PyList>() || v.is_instance_of::<PyTuple>() {
        let a = Array::new(ctx.clone()).map_err(err)?;
        for (i, item) in v.try_iter()?.enumerate() {
            a.set(i, to_js(ctx, &item?)?).map_err(err)?;
        }
        return Ok(a.into_value());
    }
    Err(PyTypeError::new_err(format!(
        "The sheet's input holds a {}, not a JSON value",
        v.get_type().name()?
    )))
}

/// A JavaScript value as JSON (the engine's serde types read it): `undefined`
/// members are left out, a number that is not finite is `null`.
fn to_json(v: &Value<'_>) -> serde_json::Value {
    if let Some(b) = v.as_bool() {
        serde_json::Value::Bool(b)
    } else if let Some(i) = v.as_int() {
        serde_json::Value::from(i)
    } else if let Some(f) = v.as_float() {
        serde_json::Number::from_f64(f).map_or(serde_json::Value::Null, serde_json::Value::Number)
    } else if let Some(s) = v.as_string() {
        serde_json::Value::String(s.to_string().unwrap_or_default())
    } else if let Some(a) = v.as_array() {
        serde_json::Value::Array(
            a.iter::<Value>()
                .filter_map(Result::ok)
                .map(|x| to_json(&x))
                .collect(),
        )
    } else if let Some(o) = v.as_object() {
        let mut map = serde_json::Map::new();
        for (k, x) in o.props::<String, Value>().filter_map(Result::ok) {
            if !x.is_undefined() {
                map.insert(k, to_json(&x));
            }
        }
        serde_json::Value::Object(map)
    } else {
        serde_json::Value::Null
    }
}

/// A point list from JavaScript (`[[x, y], ...]`).
fn points(line: Vec<Vec<f64>>) -> Vec<Pt> {
    line.into_iter()
        .map(|p| {
            [
                p.first().copied().unwrap_or(f64::NAN),
                p.get(1).copied().unwrap_or(f64::NAN),
            ]
        })
        .collect()
}

fn js_points<'js>(ctx: &Ctx<'js>, pts: &[Pt]) -> rquickjs::Result<Array<'js>> {
    let a = Array::new(ctx.clone())?;
    for (i, p) in pts.iter().enumerate() {
        let xy = Array::new(ctx.clone())?;
        xy.set(0, p[0])?;
        xy.set(1, p[1])?;
        a.set(i, xy)?;
    }
    Ok(a)
}

/// The engine's functions the drawing calls (packages/render/src/geometry.ts).
fn register_geometry<'js>(ctx: &Ctx<'js>) -> rquickjs::Result<()> {
    let g = Object::new(ctx.clone())?;
    g.set(
        "calculate_polygon_area",
        Function::new(ctx.clone(), |x: Vec<f64>, y: Vec<f64>| {
            calculate_polygon_area(&x, &y)
        })?,
    )?;
    g.set(
        "get_y_at_x_strict",
        Function::new(
            ctx.clone(),
            |ctx: Ctx<'_>, lx: Vec<f64>, ly: Vec<f64>, x: f64| {
                get_y_at_x_strict((&lx, &ly), x)
                    .map_err(|e| Exception::throw_message(&ctx, &e.message))
            },
        )?,
    )?;
    g.set(
        "is_point_in_polygon",
        Function::new(ctx.clone(), |px: f64, py: f64, x: Vec<f64>, y: Vec<f64>| {
            is_point_in_polygon(px, py, &x, &y)
        })?,
    )?;
    g.set(
        "polygonize_regions",
        Function::new(
            ctx.clone(),
            |ctx: Ctx<'js>,
             px: Vec<f64>,
             py: Vec<f64>,
             lines: Vec<Vec<Vec<f64>>>|
             -> rquickjs::Result<Array<'js>> {
                let lines: Vec<Vec<Pt>> = lines.into_iter().map(points).collect();
                let faces = polygonize_regions(&px, &py, &lines)
                    .map_err(|e| Exception::throw_message(&ctx, &e.message))?;
                let out = Array::new(ctx.clone())?;
                for (i, f) in faces.iter().enumerate() {
                    let o = Object::new(ctx.clone())?;
                    o.set("outer", js_points(&ctx, &f.outer)?)?;
                    let holes = Array::new(ctx.clone())?;
                    for (j, h) in f.holes.iter().enumerate() {
                        holes.set(j, js_points(&ctx, h)?)?;
                    }
                    o.set("holes", holes)?;
                    out.set(i, o)?;
                }
                Ok(out)
            },
        )?,
    )?;
    g.set(
        "suction_angle",
        Function::new(ctx.clone(), |ctx: Ctx<'_>, model: Value<'_>| {
            let model: MaterialModel = serde_json::from_value(to_json(&model))
                .map_err(|e| Exception::throw_type(&ctx, &format!("material model: {e}")))?;
            Ok::<f64, rquickjs::Error>(suction_angle(&model))
        })?,
    )?;
    ctx.globals().set("cslopeGeometry", g)
}

/// `Math.hypot` as V8 computes it (the app's drawing runs in V8): the
/// values scaled by the largest, their squares summed with Kahan's
/// compensation, the root scaled back (V8's src/builtins/math.tq,
/// `MathHypot`). Not the engine's `js::math::hypot`, which is correctly
/// rounded and differs from V8 in the last bit for some arguments.
fn v8_hypot(values: &[f64]) -> f64 {
    let mut max = 0.0_f64;
    let mut nan = false;
    for v in values {
        if v.is_nan() {
            nan = true;
        } else if v.abs() > max {
            max = v.abs();
        }
    }
    if max == f64::INFINITY {
        return f64::INFINITY;
    }
    if nan {
        return f64::NAN;
    }
    if max == 0.0 {
        return 0.0;
    }
    let mut sum = 0.0_f64;
    let mut compensation = 0.0_f64;
    for v in values {
        let n = v.abs() / max;
        let summand = n * n - compensation;
        let preliminary = sum + summand;
        compensation = (preliminary - sum) - summand;
        sum = preliminary;
    }
    sum.sqrt() * max
}

/// A function of one number.
type Unary = fn(f64) -> f64;

/// `Math`'s transcendental functions as the engine computes them.
fn register_math(ctx: &Ctx<'_>) -> rquickjs::Result<()> {
    let m: Object = ctx.globals().get("Math")?;
    let unary: [(&str, Unary); 8] = [
        ("sin", math::sin),
        ("cos", math::cos),
        ("tan", math::tan),
        ("asin", math::asin),
        ("acos", math::acos),
        ("atan", math::atan),
        ("exp", math::exp),
        ("log", math::log),
    ];
    for (name, f) in unary {
        m.set(
            name,
            Function::new(ctx.clone(), move |x: Coerced<f64>| f(x.0))?,
        )?;
    }
    m.set(
        "atan2",
        Function::new(ctx.clone(), |y: Coerced<f64>, x: Coerced<f64>| {
            math::atan2(y.0, x.0)
        })?,
    )?;
    m.set(
        "pow",
        Function::new(ctx.clone(), |x: Coerced<f64>, y: Coerced<f64>| {
            math::pow(x.0, y.0)
        })?,
    )?;
    m.set(
        "hypot",
        Function::new(ctx.clone(), |xs: Rest<Coerced<f64>>| {
            v8_hypot(&xs.0.iter().map(|x| x.0).collect::<Vec<_>>())
        })?,
    )?;
    Ok(())
}

fn new_sheet() -> PyResult<Sheet> {
    let rt = Runtime::new().map_err(|e| js_error("Starting the drawing failed", e))?;
    rt.set_memory_limit(MEMORY_LIMIT);
    let context = Context::full(&rt).map_err(|e| js_error("Starting the drawing failed", e))?;
    context.with(|ctx| -> PyResult<()> {
        register_geometry(&ctx)
            .and_then(|()| register_math(&ctx))
            .catch(&ctx)
            .map_err(|e| js_error("Starting the drawing failed", e))?;
        ctx.eval::<(), _>(SHEET_JS)
            .catch(&ctx)
            .map_err(|e| js_error("Loading the drawing failed", e))
    })?;
    Ok((rt, context))
}

/// The PDF of a result sheet: `input` as `cslopeSheet.pdf` takes it
/// (packages/render/src/sheet.ts: the model's dict, its result, the
/// options), the PDF's bytes back.
#[pyfunction]
pub fn sheet_pdf<'py>(
    py: Python<'py>,
    input: &Bound<'py, PyDict>,
) -> PyResult<Bound<'py, PyBytes>> {
    SHEET.with(|cell| {
        let mut slot = cell.borrow_mut();
        if slot.is_none() {
            *slot = Some(new_sheet()?);
        }
        let (_, context) = slot.as_ref().expect("made above");
        context.with(|ctx| {
            let arg = to_js(&ctx, input.as_any())?;
            let text = (|| -> rquickjs::Result<String> {
                let sheet: Object = ctx.globals().get("cslopeSheet")?;
                let pdf: Function = sheet.get("pdf")?;
                pdf.call((arg,))
            })()
            .catch(&ctx)
            .map_err(|e| PyValueError::new_err(format!("Drawing the sheet failed: {e}")))?;
            // (jsPDF's output: one character per byte)
            let mut bytes = Vec::with_capacity(text.len());
            for c in text.chars() {
                let b = u8::try_from(u32::from(c))
                    .map_err(|_| js_error("Drawing the sheet failed", "the PDF is not bytes"))?;
                bytes.push(b);
            }
            Ok(PyBytes::new(py, &bytes))
        })
    })
}
