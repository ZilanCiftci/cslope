//! A number of a definition's geometry that is not finite is refused where
//! the definition enters the engine, with the JSON pointer `validate` gives
//! the value (issue #285).
//!
//! NaN, +∞ and −∞ are put into each kind of coordinate of every
//! verification definition (golden/verification.json) and of one definition
//! made here with the kinds the verification problems lack (a water level,
//! a rapid drawdown, block search objects, a surface's axis). Each must be
//! refused by `to_canonical_slope_definition` and by `build_slope` (the two
//! doors every caller passes), and the definitions as they are must still
//! build.
#![allow(clippy::disallowed_methods)]

mod common;

use cslope_engine::api::ctx::RunCtx;
use cslope_engine::api::run_analysis::run_analysis;
use cslope_engine::fem::summary::run_fem_summary;
use cslope_engine::model::build_slope::build_slope;
use cslope_engine::model::canonical::to_canonical_slope_definition;
use cslope_engine::model::reliability::{analyse_reliability, RandomVariable, ReliabilityOptions};
use cslope_engine::model::slope::AnalysisOptionsPatch;
use cslope_engine::types::finite::first_non_finite;
use cslope_engine::types::slope_definition::{
    BlockSearchObject, CustomSurface, RapidDrawdown, SlopeDefinition, WaterTableDefinition,
    WaterTableMode, WaterTableValue,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;

/// Puts `v` into one number of the definition and gives the number's
/// path; None when the definition has no such number.
type Put = fn(&mut SlopeDefinition, f64) -> Option<String>;

/// x (k = 0) or y (k = 1) of the middle point of a list.
fn in_points(list: &mut [[f64; 2]], k: usize, v: f64) -> Option<String> {
    let i = list.len().checked_sub(1)? / 2;
    list[i][k] = v;
    Some(format!("/{i}/{k}"))
}

/// The last entry of an optional list (so that an index above 0 is named
/// where there is one).
fn last<T>(list: &mut Option<Vec<T>>) -> Option<(usize, &mut T)> {
    let list = list.as_mut()?;
    let i = list.len().checked_sub(1)?;
    Some((i, &mut list[i]))
}

macro_rules! point_kinds {
    ($name:literal, |$d:ident, $k:ident, $v:ident| $body:expr) => {
        [
            (
                concat!($name, " x"),
                (|$d, $v| {
                    let $k = 0;
                    $body
                }) as Put,
            ),
            (
                concat!($name, " y"),
                (|$d, $v| {
                    let $k = 1;
                    $body
                }) as Put,
            ),
        ]
    };
}

macro_rules! field_kind {
    ($list:ident, $key:literal, $field:ident) => {
        (
            concat!(stringify!($list), " ", $key),
            (|d, v| {
                let (i, e) = last(&mut d.$list)?;
                e.$field = v;
                Some(format!("/{}/{i}/{}", KEYS[stringify!($list)], $key))
            }) as Put,
        )
    };
}

/// The definition's key of each list (camelCase).
static KEYS: std::sync::LazyLock<BTreeMap<&str, &str>> = std::sync::LazyLock::new(|| {
    BTreeMap::from([
        ("udls", "udls"),
        ("line_loads", "lineLoads"),
        ("reinforcements", "reinforcements"),
        ("piles", "piles"),
    ])
});

/// Every kind of number the check covers.
fn kinds() -> Vec<(&'static str, Put)> {
    let mut kinds: Vec<(&'static str, Put)> = Vec::new();
    kinds.extend(point_kinds!("coordinates", |d, k, v| {
        in_points(&mut d.coordinates, k, v).map(|p| format!("/coordinates{p}"))
    }));
    kinds.extend(point_kinds!("materialBoundaries", |d, k, v| {
        let (i, b) = last(&mut d.material_boundaries)?;
        in_points(&mut b.coordinates, k, v)
            .map(|p| format!("/materialBoundaries/{i}/coordinates{p}"))
    }));
    kinds.extend(point_kinds!("regionAssignments", |d, k, v| {
        let (i, a) = last(&mut d.region_assignments)?;
        a.point[k] = v;
        Some(format!("/regionAssignments/{i}/point/{k}"))
    }));
    kinds.push(("waterTable level", |d, v| {
        match &mut d.water_table.as_mut()?.value {
            WaterTableValue::Level(level) => *level = v,
            _ => return None,
        }
        Some("/waterTable/value".into())
    }));
    kinds.extend(point_kinds!("waterTable points", |d, k, v| {
        match &mut d.water_table.as_mut()?.value {
            WaterTableValue::Points(points) => {
                in_points(points, k, v).map(|p| format!("/waterTable/value{p}"))
            }
            _ => None,
        }
    }));
    kinds.extend(point_kinds!("waterTables", |d, k, v| {
        let (i, t) = last(&mut d.water_tables)?;
        in_points(&mut t.coordinates, k, v).map(|p| format!("/waterTables/{i}/coordinates{p}"))
    }));
    kinds.extend(point_kinds!("rapidDrawdown", |d, k, v| {
        in_points(&mut d.rapid_drawdown.as_mut()?.water_before, k, v)
            .map(|p| format!("/rapidDrawdown/waterBefore{p}"))
    }));
    kinds.extend(point_kinds!("waternet headLines", |d, k, v| {
        let lines = &mut d.waternet.as_mut()?.head_lines;
        let i = lines.len().checked_sub(1)?;
        in_points(&mut lines[i].points, k, v).map(|p| format!("/waternet/headLines/{i}/points{p}"))
    }));
    kinds.extend(point_kinds!("waternet referenceLines", |d, k, v| {
        let lines = &mut d.waternet.as_mut()?.reference_lines;
        let i = lines.len().checked_sub(1)?;
        in_points(&mut lines[i].points, k, v)
            .map(|p| format!("/waternet/referenceLines/{i}/points{p}"))
    }));
    kinds.extend([
        field_kind!(udls, "magnitude", magnitude),
        field_kind!(udls, "x1", x1),
        field_kind!(udls, "x2", x2),
        field_kind!(line_loads, "magnitude", magnitude),
        field_kind!(line_loads, "x", x),
        field_kind!(reinforcements, "x1", x1),
        field_kind!(reinforcements, "y1", y1),
        field_kind!(reinforcements, "x2", x2),
        field_kind!(reinforcements, "y2", y2),
        ("reinforcements prestress", |d, v| {
            let (i, r) = last(&mut d.reinforcements)?;
            r.prestress = Some(v);
            Some(format!("/reinforcements/{i}/prestress"))
        }),
        field_kind!(piles, "x1", x1),
        field_kind!(piles, "y1", y1),
        field_kind!(piles, "x2", x2),
        field_kind!(piles, "y2", y2),
    ]);
    kinds.extend([
        (
            "analysisLimits entryLeftX",
            (|d, v| {
                d.analysis_limits.as_mut()?.entry_left_x = v;
                Some("/analysisLimits/entryLeftX".into())
            }) as Put,
        ),
        ("analysisLimits entryRightX", |d, v| {
            d.analysis_limits.as_mut()?.entry_right_x = v;
            Some("/analysisLimits/entryRightX".into())
        }),
        ("analysisLimits exitLeftX", |d, v| {
            d.analysis_limits.as_mut()?.exit_left_x = v;
            Some("/analysisLimits/exitLeftX".into())
        }),
        ("analysisLimits exitRightX", |d, v| {
            d.analysis_limits.as_mut()?.exit_right_x = v;
            Some("/analysisLimits/exitRightX".into())
        }),
    ]);
    kinds.extend(point_kinds!("customSurfaces points", |d, k, v| {
        let (i, s) = last(&mut d.custom_surfaces)?;
        in_points(&mut s.points, k, v).map(|p| format!("/customSurfaces/{i}/points{p}"))
    }));
    kinds.extend(point_kinds!("customSurfaces axis", |d, k, v| {
        let (i, s) = last(&mut d.custom_surfaces)?;
        s.axis.as_mut()?[k] = v;
        Some(format!("/customSurfaces/{i}/axis/{k}"))
    }));
    kinds.extend(point_kinds!("blockSearchObjects", |d, k, v| {
        let (i, o) = last(&mut d.block_search_objects)?;
        in_points(&mut o.points, k, v).map(|p| format!("/blockSearchObjects/{i}/points{p}"))
    }));
    kinds.extend(point_kinds!("earlierStage coordinates", |d, k, v| {
        in_points(&mut d.earlier_stage.as_mut()?.coordinates, k, v)
            .map(|p| format!("/earlierStage/coordinates{p}"))
    }));
    kinds.extend(point_kinds!("earlierStage waterTable", |d, k, v| {
        match &mut d.earlier_stage.as_mut()?.water_table.as_mut()?.value {
            WaterTableValue::Points(points) => {
                in_points(points, k, v).map(|p| format!("/earlierStage/waterTable/value{p}"))
            }
            _ => None,
        }
    }));
    kinds
}

fn verification_definitions() -> Vec<(String, SlopeDefinition)> {
    let cases: Vec<Value> = common::verification_cases();
    cases
        .iter()
        .map(|c| {
            (
                c["id"].as_str().unwrap().to_string(),
                serde_json::from_value(c["definition"].clone()).expect("a slope definition"),
            )
        })
        .collect()
}

/// A slope with what the verification problems lack: a water level, the
/// water before a rapid drawdown, block search objects and a custom
/// surface with its axis.
fn with_the_rest() -> SlopeDefinition {
    let mut d: SlopeDefinition = serde_json::from_value(json!({
        "coordinates": [[0, 0], [0, 15], [15, 15], [35, 5], [50, 5], [50, 0]],
        "materials": [{ "name": "Clay", "model": { "kind": "undrained", "unitWeight": 18, "undrainedShearStrength": 40 } }],
    }))
    .unwrap();
    d.water_table = Some(WaterTableDefinition {
        mode: WaterTableMode::Height,
        value: WaterTableValue::Level(4.0),
        follow_boundary: None,
        free_water: None,
    });
    d.rapid_drawdown = Some(RapidDrawdown {
        water_before: vec![[0.0, 12.0], [25.0, 10.0], [50.0, 10.0]],
    });
    d.block_search_objects = Some(vec![
        BlockSearchObject {
            points: vec![[12.0, 4.0], [18.0, 3.0]],
        },
        BlockSearchObject {
            points: vec![[30.0, 2.0], [36.0, 2.0]],
        },
    ]);
    d.custom_surfaces = Some(vec![CustomSurface {
        points: vec![[10.0, 15.0], [20.0, 6.0], [38.0, 5.0]],
        axis: Some([30.0, 30.0]),
    }]);
    d
}

fn js(v: f64) -> &'static str {
    if v.is_nan() {
        "NaN"
    } else if v > 0.0 {
        "Infinity"
    } else {
        "-Infinity"
    }
}

/// What the two doors say of a definition: the error of each, or "built".
fn doors(d: &SlopeDefinition) -> [Result<(), String>; 2] {
    [
        to_canonical_slope_definition(d, None)
            .map(|_| ())
            .map_err(|e| e.message),
        build_slope(d).map(|_| ()).map_err(|e| e.message),
    ]
}

#[test]
fn every_kind_of_coordinate_that_is_not_finite_is_refused_with_its_path() {
    let mut definitions = verification_definitions();
    definitions.push(("the rest".into(), with_the_rest()));
    let kinds = kinds();
    let mut tried: BTreeMap<&str, usize> = kinds.iter().map(|(name, _)| (*name, 0)).collect();
    let mut wrong: Vec<String> = Vec::new();
    for (id, def) in &definitions {
        // as it is: no number is found, and the engine builds it
        assert_eq!(first_non_finite(def), None, "{id}");
        let canonical = to_canonical_slope_definition(def, None)
            .unwrap_or_else(|e| panic!("{id} as it is: {}", e.message));
        build_slope(&canonical).unwrap_or_else(|e| panic!("{id} as it is: {}", e.message));
        for (name, put) in &kinds {
            for v in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
                let mut bad = def.clone();
                let Some(path) = put(&mut bad, v) else {
                    continue;
                };
                *tried.get_mut(name).unwrap() += 1;
                let want = format!(
                    "The value at {path} is {}: it must be a finite number.",
                    js(v)
                );
                for (door, got) in ["to_canonical_slope_definition", "build_slope"]
                    .iter()
                    .zip(doors(&bad))
                {
                    if got.as_ref().err() != Some(&want) {
                        wrong.push(format!(
                            "{id}: {name} = {} at {path}: {door} gave {}",
                            js(v),
                            match got {
                                Ok(()) => "no error".to_string(),
                                Err(m) => format!("\"{m}\""),
                            }
                        ));
                    }
                }
            }
        }
    }
    let never: Vec<&str> = tried
        .iter()
        .filter(|(_, n)| **n == 0)
        .map(|(name, _)| *name)
        .collect();
    assert!(never.is_empty(), "kinds no definition has: {never:?}");
    assert!(
        wrong.is_empty(),
        "{} of the values were not refused with their path; the first 60:\n{}",
        wrong.len(),
        wrong
            .iter()
            .take(60)
            .cloned()
            .collect::<Vec<_>>()
            .join("\n")
    );
}

#[test]
fn a_custom_circle_that_is_not_finite_is_refused_by_build_slope_as_before() {
    // (its own check, which gives the circle's center and radius)
    let mut tried = 0;
    for (id, def) in verification_definitions() {
        let Some(n) = def.custom_search_planes.as_ref().map(Vec::len) else {
            continue;
        };
        for v in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            for k in 0..3 {
                let mut bad = def.clone();
                let c = &mut bad.custom_search_planes.as_mut().unwrap()[n - 1];
                *[&mut c.cx, &mut c.cy, &mut c.radius][k] = v;
                assert_eq!(first_non_finite(&bad), None, "{id}");
                let canonical = to_canonical_slope_definition(&bad, None).unwrap();
                let e = build_slope(&canonical).map(|_| ()).expect_err(&id);
                assert!(
                    e.message
                        .contains("needs a finite center and a positive radius"),
                    "{id}: {}",
                    e.message
                );
                tried += 1;
            }
        }
    }
    assert!(tried > 0);
}

/// Issue #285's case: verification problem V105b with a NaN x in a head
/// line of its waternet gave F 0.800 for 1.004 without an error.
fn v105b_with_nan() -> SlopeDefinition {
    let (_, mut def) = verification_definitions()
        .into_iter()
        .find(|(id, _)| id.starts_with("V105b"))
        .expect("V105b");
    def.waternet.as_mut().unwrap().head_lines[0].points[2][0] = f64::NAN;
    def
}

const V105B: &str =
    "The value at /waternet/headLines/0/points/2/0 is NaN: it must be a finite number.";

#[test]
fn the_analysis_refuses_a_nan_in_a_head_line() {
    let def = v105b_with_nan();
    let r = run_analysis(
        &def,
        &AnalysisOptionsPatch::default(),
        &mut RunCtx::default(),
    );
    assert_eq!(r.err().map(|e| e.message).as_deref(), Some(V105B));
}

#[test]
fn the_finite_element_summary_refuses_a_nan_in_a_head_line() {
    let mut settings = cslope_engine::types::default_fem_settings();
    settings.enabled = true;
    let r = run_fem_summary(&v105b_with_nan(), &settings, &mut RunCtx::default());
    assert_eq!(r.err().map(|e| e.message).as_deref(), Some(V105B));
}

#[test]
fn the_reliability_analysis_refuses_a_nan_in_a_head_line() {
    let variables: Vec<RandomVariable> =
        serde_json::from_value(json!([{ "material": 0, "field": "unitWeight", "sd": 1 }])).unwrap();
    let ro: ReliabilityOptions = serde_json::from_value(json!({ "method": "taylor" })).unwrap();
    let r = analyse_reliability(
        &v105b_with_nan(),
        &AnalysisOptionsPatch::default(),
        &variables,
        &ro,
        &mut RunCtx::default(),
    );
    assert_eq!(r.err().map(|e| e.message).as_deref(), Some(V105B));
}

#[test]
fn a_line_load_s_angle_and_y_that_are_not_finite_stay_left_out() {
    // (they read as a vertical load at the ground, as before: types/finite.rs)
    let mut def = with_the_rest();
    def.line_loads = Some(
        serde_json::from_value(json!([{ "magnitude": 10, "x": 8, "angle": 20, "y": 15 }])).unwrap(),
    );
    for v in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        let mut d = def.clone();
        let load = &mut d.line_loads.as_mut().unwrap()[0];
        (load.angle, load.y) = (Some(v), Some(v));
        assert_eq!(first_non_finite(&d), None);
        let slope = build_slope(&to_canonical_slope_definition(&d, None).unwrap()).unwrap();
        assert_eq!(slope.line_loads()[0].y, None);
        assert_eq!(slope.line_loads()[0].angle, 0.0);
    }
}
