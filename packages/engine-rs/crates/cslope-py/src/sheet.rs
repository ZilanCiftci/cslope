//! The result sheet as PDF (issue #223): the app's own PDF drawing
//! (packages/desktop/src/features/pdf), bundled into one script
//! (sheet/sheet.js, built by packages/render/scripts/build.ts) and run here
//! in QuickJS, so that the library draws exactly the app's sheet.
//!
//! The drawing calls the engine for a few geometry functions; in the app
//! they are the WebAssembly exports, here the same Rust functions,
//! registered as `cslopeGeometry` (packages/render/src/geometry.ts names
//! them). The functions of `Math` that `register_math` lists (`Math.sin`,
//! ...) are the engine's too (`cslope_engine::js::math`, the libm crate, as
//! in WebAssembly), not the platform's C library, so that a sheet prints
//! the same numbers on the platforms for those; the rest of `Math` and the
//! `**` operator are QuickJS's own (see `register_math`).
//!
//! One JavaScript runtime per thread, made on the first call and kept. The
//! drawing runs with the interpreter lock held and is bounded four ways:
//! the nesting of its input (`MAX_DEPTH`), its memory (`MEMORY_LIMIT`), its
//! stack (`STACK_LIMIT`) and its time (`DEADLINE_S`); Ctrl-C stops it
//! (`interrupted`). A runtime that was stopped or ran out of memory is
//! dropped, and the next call makes a new one.

use cslope_engine::js::math;
use cslope_engine::math::{calculate_polygon_area, get_y_at_x_strict, is_point_in_polygon};
use cslope_engine::model::geometry_ops::{polygonize_regions_until, Pt};
use cslope_engine::types::{suction_angle, MaterialModel};
use pyo3::exceptions::{PyMemoryError, PyRuntimeError, PyTimeoutError, PyTypeError, PyValueError};
use pyo3::prelude::*;
use pyo3::types::{PyBool, PyBytes, PyDict, PyFloat, PyInt, PyList, PyString, PyTuple};
use rquickjs::object::Property;
use rquickjs::prelude::{Coerced, Rest};
use rquickjs::{
    Array, CatchResultExt, CaughtError, Context, Ctx, Exception, Function, Object, Runtime, Value,
};
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::time::{Duration, Instant};

/// The bundle of the drawing (committed; packages/render/scripts/build.ts).
const SHEET_JS: &str = include_str!("../sheet/sheet.js");

/// Memory the JavaScript runtime may use, 256 MB: loading the drawing and
/// drawing the test sheets takes between 12 and 16 MB (measured 2026-12-21
/// by lowering this limit until they failed), so a sheet has more than
/// ten times that; past it the drawing ends with MemoryError.
const MEMORY_LIMIT: usize = 256 << 20;

/// The JavaScript stack, 512 KB (loading the drawing and drawing the test
/// sheets takes between 32 and 48 KB). rquickjs is built without its
/// `parallel` feature, so QuickJS measures the stack from where the thread's
/// runtime was made, not from each call: a later call from a deeper native
/// frame has that much less of it, and would fail with "Maximum call stack
/// size exceeded" although the stack is not exhausted (measured in Python
/// 3.13: 300 nested calls through a C function were drawn, 600 not). So a call from
/// more than `STACK_SLACK` deeper than where the runtime was made makes a
/// new runtime there (`draw`; about 0.1 s). The limitation that is left: the
/// limit guards the native stack only where the thread has this much free
/// below the frame of the call.
const STACK_LIMIT: usize = 512 << 10;

/// How much deeper in the native stack than where its runtime was made a
/// drawing may start (the stack it is then short of; a drawing has
/// `STACK_LIMIT` less this, eight times what it takes).
const STACK_SLACK: usize = 128 << 10;

/// How deep the sheet's input may nest (a model's dict nests about ten
/// levels): a dict that holds itself, or a list nested without end, is
/// refused instead of overflowing the stack.
const MAX_DEPTH: usize = 200;

/// The seconds one drawing may take when the caller gives none, loading
/// the drawing included; past it the drawing ends with TimeoutError. The
/// test sheets take 0.1 to 0.2 s each, a view locked on one meter of a
/// model about 3 s, and narrower views grow without a practical end: five
/// minutes is never reached by a sheet one would print, and it bounds a
/// drawing where Ctrl-C does not reach (a thread other than the main one, a
/// server).
const DEADLINE_S: f64 = 300.0;

/// A JavaScript runtime with the drawing loaded, and where in the native
/// stack it was made (the address of a local of `draw`).
type Sheet = (Runtime, Context, usize);

/// Why the runtime's interrupt handler stopped the drawing.
enum Stop {
    /// A Python signal handler raised (Ctrl-C: KeyboardInterrupt).
    Signal(PyErr),
    /// The drawing's time was up.
    Deadline,
}

thread_local! {
    static SHEET: RefCell<Option<Sheet>> = const { RefCell::new(None) };
    /// When the running drawing must have ended.
    static DEADLINE: Cell<Option<Instant>> = const { Cell::new(None) };
    /// Set by `interrupted` when it stops the drawing.
    static STOP: RefCell<Option<Stop>> = const { RefCell::new(None) };
}

fn js_error(what: &str, e: impl std::fmt::Display) -> PyErr {
    PyRuntimeError::new_err(format!("{what}: {e}"))
}

/// The runtime's interrupt handler (QuickJS calls it every few thousand
/// operations; true stops the script with an exception it cannot catch):
/// runs Python's pending signal handlers, so that Ctrl-C raises
/// KeyboardInterrupt in the middle of a drawing (on the main thread; Python
/// handles signals nowhere else), and checks the deadline.
fn interrupted() -> bool {
    // (already stopped, from inside a native step: the division into
    // regions asks too, and its error could be caught by the script)
    if STOP.with_borrow(Option::is_some) {
        return true;
    }
    let stop = match Python::attach(|py| py.check_signals()) {
        Err(e) => Stop::Signal(e),
        Ok(()) if DEADLINE.get().is_some_and(|d| Instant::now() >= d) => Stop::Deadline,
        Ok(()) => return false,
    };
    STOP.set(Some(stop));
    true
}

/// A failure in the runtime as a Python exception, and whether the runtime
/// must be dropped (it was stopped, or ran out of memory: its state is not
/// to be trusted). `plain` makes the exception of any other failure.
fn failure(what: &str, e: &CaughtError<'_>, plain: fn(String) -> PyErr) -> (PyErr, bool) {
    match STOP.take() {
        Some(Stop::Signal(e)) => return (e, true),
        Some(Stop::Deadline) => {
            return (
                PyTimeoutError::new_err(format!(
                    "{what}: the drawing did not finish in its time and was stopped"
                )),
                true,
            )
        }
        None => {}
    }
    // (QuickJS throws `null` when it cannot allocate the error itself)
    let out_of_memory = match e {
        CaughtError::Error(e) => matches!(e, rquickjs::Error::Allocation),
        CaughtError::Value(v) => v.is_null(),
        CaughtError::Exception(e) => e.message().is_some_and(|m| m == "out of memory"),
    };
    if out_of_memory {
        return (
            PyMemoryError::new_err(format!(
                "{what}: the drawing ran out of memory (it may use {} MB)",
                MEMORY_LIMIT >> 20
            )),
            true,
        );
    }
    (plain(format!("{what}: {e}")), false)
}

/// An exception with whether to drop the runtime.
type Failure = (PyErr, bool);

fn kept(e: PyErr) -> Failure {
    (e, false)
}

/// A Python value (the JSON types) as a JavaScript value. `depth`: how many
/// containers hold it.
fn to_js<'js>(ctx: &Ctx<'js>, v: &Bound<'_, PyAny>, depth: usize) -> Result<Value<'js>, Failure> {
    let err = |e: rquickjs::Error| {
        let caught = Err::<(), _>(e).catch(ctx).expect_err("an error");
        failure(
            "Passing the model to the drawing failed",
            &caught,
            PyRuntimeError::new_err,
        )
    };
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
        let f: f64 = v.extract().map_err(kept)?;
        return Ok(Value::new_float(ctx.clone(), f));
    }
    if let Ok(f) = v.cast::<PyFloat>() {
        return Ok(Value::new_float(ctx.clone(), f.value()));
    }
    if let Ok(s) = v.cast::<PyString>() {
        let s = rquickjs::String::from_str(ctx.clone(), s.to_str().map_err(kept)?).map_err(err)?;
        return Ok(s.into_value());
    }
    if depth >= MAX_DEPTH {
        return Err(kept(PyValueError::new_err(format!(
            "The sheet's input is nested more than {MAX_DEPTH} levels deep (a dict or a list that holds itself?)"
        ))));
    }
    if let Ok(d) = v.cast::<PyDict>() {
        let o = Object::new(ctx.clone()).map_err(err)?;
        for (k, item) in d.iter() {
            let key: String = k.extract().map_err(|_| {
                kept(PyTypeError::new_err(
                    "The sheet's input has a key that is not a string",
                ))
            })?;
            let value = to_js(ctx, &item, depth + 1)?;
            if key == "__proto__" {
                // Assigning this key would set the object's prototype (the
                // setter of Object.prototype): defined as a property of its
                // own instead, as JSON.parse reads it.
                let own = Property::from(value).writable().configurable().enumerable();
                o.prop(key, own).map_err(err)?;
            } else {
                o.set(key, value).map_err(err)?;
            }
        }
        return Ok(o.into_value());
    }
    if v.is_instance_of::<PyList>() || v.is_instance_of::<PyTuple>() {
        let a = Array::new(ctx.clone()).map_err(err)?;
        for (i, item) in v.try_iter().map_err(kept)?.enumerate() {
            a.set(i, to_js(ctx, &item.map_err(kept)?, depth + 1)?)
                .map_err(err)?;
        }
        return Ok(a.into_value());
    }
    let name = v.get_type().name().map_err(kept)?;
    Err(kept(PyTypeError::new_err(format!(
        "The sheet's input holds a {name}, not a JSON value"
    ))))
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
                // (stopped by the deadline and by Ctrl-C like the script:
                // the division of hundreds of crossing boundaries takes
                // seconds to minutes, issue #269)
                let faces = polygonize_regions_until(&px, &py, &lines, Rc::new(interrupted))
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

/// The functions of `Math` listed here as the engine computes them. The
/// others (`Math.log10`, `Math.sinh`, ...) and the `**` operator stay
/// QuickJS's own, which call the platform's C library: a number drawn
/// through one of them can differ in its last bit between platforms.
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

fn new_sheet(made_at: usize) -> PyResult<Sheet> {
    let rt = Runtime::new().map_err(|e| js_error("Starting the drawing failed", e))?;
    rt.set_memory_limit(MEMORY_LIMIT);
    rt.set_max_stack_size(STACK_LIMIT);
    rt.set_interrupt_handler(Some(Box::new(interrupted)));
    let context = Context::full(&rt).map_err(|e| js_error("Starting the drawing failed", e))?;
    context.with(|ctx| -> PyResult<()> {
        register_geometry(&ctx)
            .and_then(|()| register_math(&ctx))
            .catch(&ctx)
            .map_err(|e| failure("Starting the drawing failed", &e, PyRuntimeError::new_err).0)?;
        ctx.eval::<(), _>(SHEET_JS)
            .catch(&ctx)
            .map_err(|e| failure("Loading the drawing failed", &e, PyRuntimeError::new_err).0)
    })?;
    Ok((rt, context, made_at))
}

/// The PDF of a result sheet: `input` as `cslopeSheet.pdf` takes it
/// (packages/render/src/sheet.ts: the model's dict, its result, the
/// options), the PDF's bytes back. `timeout`: the seconds the drawing may
/// take (default `DEADLINE_S`); TimeoutError when it takes longer.
#[pyfunction]
#[pyo3(signature = (input, timeout=None))]
pub fn sheet_pdf<'py>(
    py: Python<'py>,
    input: &Bound<'py, PyDict>,
    timeout: Option<f64>,
) -> PyResult<Bound<'py, PyBytes>> {
    let timeout = timeout.unwrap_or(DEADLINE_S);
    if timeout.is_nan() || timeout <= 0.0 {
        return Err(PyValueError::new_err(
            "timeout is a number of seconds above 0",
        ));
    }
    SHEET.with(|cell| {
        // (taken while a drawing runs: a signal handler that draws a sheet)
        let Ok(mut slot) = cell.try_borrow_mut() else {
            return Err(PyRuntimeError::new_err(
                "A sheet is being drawn on this thread: draw this one after it",
            ));
        };
        STOP.set(None);
        // (also for loading the drawing, on the first call)
        DEADLINE.set(
            Duration::try_from_secs_f64(timeout)
                .ok()
                .and_then(|d| Instant::now().checked_add(d)),
        );
        let drawn = draw(py, &mut slot, input);
        DEADLINE.set(None);
        drawn.map_err(|(e, drop_runtime)| {
            if drop_runtime {
                *slot = None;
            }
            e
        })
    })
}

fn draw<'py>(
    py: Python<'py>,
    slot: &mut Option<Sheet>,
    input: &Bound<'py, PyDict>,
) -> Result<Bound<'py, PyBytes>, Failure> {
    // Where this call is in the native stack (it grows downwards on every
    // platform Python runs on): see `STACK_LIMIT`.
    let marker = 0_u8;
    let here = std::ptr::from_ref(&marker).addr();
    if slot
        .as_ref()
        .is_some_and(|(_, _, made_at)| made_at.saturating_sub(here) > STACK_SLACK)
    {
        *slot = None;
    }
    if slot.is_none() {
        // (a runtime that failed to load is not kept)
        *slot = Some(new_sheet(here).map_err(kept)?);
    }
    let (_, context, _) = slot.as_ref().expect("made above");
    context.with(|ctx| {
        let arg = to_js(&ctx, input.as_any(), 0)?;
        let text = (|| -> rquickjs::Result<String> {
            let sheet: Object = ctx.globals().get("cslopeSheet")?;
            let pdf: Function = sheet.get("pdf")?;
            pdf.call((arg,))
        })()
        .catch(&ctx)
        .map_err(|e| failure("Drawing the sheet failed", &e, PyValueError::new_err))?;
        // (jsPDF's output: one character per byte)
        let mut bytes = Vec::with_capacity(text.len());
        for c in text.chars() {
            let b = u8::try_from(u32::from(c))
                .map_err(|_| kept(js_error("Drawing the sheet failed", "the PDF is not bytes")))?;
            bytes.push(b);
        }
        Ok(PyBytes::new(py, &bytes))
    })
}
