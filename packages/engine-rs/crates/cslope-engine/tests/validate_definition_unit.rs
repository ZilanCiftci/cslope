//! Strict validation (types/validate_definition.rs, issue #55): the
//! verification definitions and the Python examples pass, and each case
//! the engine would analyse silently wrong is reported with its path and
//! code.
#![allow(clippy::disallowed_methods)]

use cslope_engine::math::polygon::outline_crossing;
use cslope_engine::model::geometry_ops::polygonize_regions;
use cslope_engine::types::validate_definition::{validate, Issue, Severity};
use serde_json::{json, Value};
use std::collections::BTreeMap;

fn golden() -> Value {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../golden/verification.json"
    );
    serde_json::from_str(&std::fs::read_to_string(path).expect("golden")).expect("json")
}

fn errors(issues: &[Issue]) -> Vec<&Issue> {
    issues
        .iter()
        .filter(|i| i.severity == Severity::Error)
        .collect()
}

#[test]
fn verification_definitions_have_no_errors() {
    let g = golden();
    let cases = g["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 189);
    let mut warnings: BTreeMap<String, usize> = BTreeMap::new();
    let mut bad = Vec::new();
    for c in cases {
        let id = c["id"].as_str().unwrap();
        for check in c["checks"].as_array().unwrap() {
            let issues = validate(&c["definition"], check.get("options"));
            for i in errors(&issues) {
                bad.push(format!("{id}: {} {} {}", i.path, i.code, i.message));
            }
        }
        for i in validate(&c["definition"], None) {
            if i.severity == Severity::Warning {
                *warnings.entry(i.code.clone()).or_default() += 1;
            }
        }
    }
    bad.dedup();
    println!("warnings by code over the 187 definitions: {warnings:?}");
    assert!(bad.is_empty(), "{} errors:\n{}", bad.len(), bad.join("\n"));
    // (the limits lie outside any realistic model)
    for code in [
        "unusual-value",
        "water-before-below-after",
        "one-point-head-line",
    ] {
        assert_eq!(warnings.get(code), None, "{code}");
    }
}

/// A clay under a crust with a phreatic line and a strip load (as
/// cslope.examples.clay_crust_with_load, with water): valid as it is.
fn base() -> Value {
    json!({
        "coordinates": [[0.0, -12.0], [0.0, 0.0], [8.0, 0.0], [20.0, -4.0], [34.0, -4.0], [34.0, -12.0]],
        "materials": [
            {"name": "Crust", "model": {"kind": "mohr-coulomb", "unitWeight": 18.0, "cohesion": 5.0, "frictionAngle": 30.0}},
            {"name": "Clay", "model": {"kind": "undrained", "unitWeight": 16.5, "unitWeightSat": 17.0, "undrainedShearStrength": 18.0}}
        ],
        "materialBoundaries": [{"coordinates": [[-0.05, -1.5], [12.55, -1.5]]}],
        "regionAssignments": [
            {"point": [3.0, -0.5], "materialName": "Crust"},
            {"point": [15.0, -8.0], "materialName": "Clay"}
        ],
        "waterTable": {"mode": "custom", "value": [[0.0, -3.0], [34.0, -3.0]], "freeWater": false},
        "udls": [{"magnitude": 20.0, "x1": 4.0, "x2": 8.0}],
        "lineLoads": [{"magnitude": 10.0, "x": 2.0}],
        "analysisLimits": {"entryLeftX": 0.0, "entryRightX": 10.0, "exitLeftX": 15.0, "exitRightX": 30.0}
    })
}

fn has(issues: &[Issue], path: &str, code: &str) -> bool {
    issues.iter().any(|i| i.path == path && i.code == code)
}

fn show(issues: &[Issue]) -> String {
    issues
        .iter()
        .map(|i| format!("{:?} {} {} {}", i.severity, i.path, i.code, i.message))
        .collect::<Vec<_>>()
        .join("\n")
}

#[track_caller]
fn assert_issue(def: &Value, path: &str, code: &str, severity: Severity) {
    let issues = validate(def, None);
    let found = issues
        .iter()
        .find(|i| i.path == path && i.code == code)
        .unwrap_or_else(|| panic!("no {code} at {path}:\n{}", show(&issues)));
    assert_eq!(found.severity, severity, "{}", show(&issues));
}

#[test]
fn the_base_model_is_valid() {
    let issues = validate(&base(), None);
    assert!(issues.is_empty(), "{}", show(&issues));
    let issues = validate(&base(), Some(&json!({"method": "Bishop", "slices": 30})));
    assert!(issues.is_empty(), "{}", show(&issues));
}

/// The two definitions of issue #93: a boundary ending past or exactly on
/// the outline split the regions it should (each assignment in a region of
/// its own).
#[test]
fn boundaries_ending_past_or_exactly_on_the_outline_split_the_regions() {
    let undrained = |name: &str, su: f64| json!({"name": name, "model": {"kind": "undrained", "unitWeight": 17.0, "unitWeightSat": 17.0, "undrainedShearStrength": su}});
    // (a) a 5 cm layer between two boundaries 0.5 m past both edges
    let thin = json!({
        "orientation": "ltr",
        "coordinates": [[0.0, 0.0], [0.0, 20.0], [40.0, 20.0], [60.0, 10.0], [100.0, 10.0], [100.0, 0.0]],
        "materials": [undrained("Top", 30.0), undrained("Thin", 1.0), undrained("Bottom", 30.0)],
        "materialBoundaries": [
            {"coordinates": [[-0.5, 5.05], [100.5, 5.05]]},
            {"coordinates": [[-0.5, 5.0], [100.5, 5.0]]}
        ],
        "regionAssignments": [
            {"point": [5.0, 15.0], "materialName": "Top"},
            {"point": [5.0, 5.025], "materialName": "Thin"},
            {"point": [5.0, 2.0], "materialName": "Bottom"}
        ]
    });
    // (b) a level ending on the face 1:3.2, at x = 3.2 · (10 − 8.2)
    let face = json!({
        "orientation": "ltr",
        "coordinates": [[-6.0, 4.0], [-6.0, 10.0], [0.0, 10.0], [6.4, 8.0], [12.4, 8.0], [12.4, 4.0]],
        "materials": [undrained("Upper", 30.0), undrained("Lower", 10.0)],
        "materialBoundaries": [{"coordinates": [[-6.1, 8.2], [5.7600000000000025, 8.2]]}],
        "regionAssignments": [
            {"point": [-5.0, 9.0], "materialName": "Upper"},
            {"point": [-5.0, 6.0], "materialName": "Lower"}
        ]
    });
    for (def, regions) in [(thin, 3), (face, 2)] {
        let issues = validate(&def, None);
        assert!(errors(&issues).is_empty(), "{}", show(&issues));
        let pts: Vec<[f64; 2]> = serde_json::from_value(def["coordinates"].clone()).unwrap();
        let lines: Vec<Vec<[f64; 2]>> = def["materialBoundaries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|b| serde_json::from_value(b["coordinates"].clone()).unwrap())
            .collect();
        let px: Vec<f64> = pts.iter().map(|p| p[0]).collect();
        let py: Vec<f64> = pts.iter().map(|p| p[1]).collect();
        let faces = polygonize_regions(&px, &py, &lines).unwrap();
        assert_eq!(faces.len(), regions);
    }
}

#[test]
fn no_region_assignments() {
    let mut d = base();
    d.as_object_mut().unwrap().remove("regionAssignments");
    assert_issue(
        &d,
        "/regionAssignments",
        "missing-region-assignments",
        Severity::Error,
    );
}

#[test]
fn a_region_without_an_assignment_and_two_in_one() {
    let mut d = base();
    d["regionAssignments"] = json!([
        {"point": [3.0, -0.5], "materialName": "Crust"},
        {"point": [4.0, -0.5], "materialName": "Clay"}
    ]);
    assert_issue(
        &d,
        "/regionAssignments",
        "unassigned-region",
        Severity::Error,
    );
    assert_issue(
        &d,
        "/regionAssignments/1",
        "duplicate-region-assignment",
        Severity::Error,
    );
    d["regionAssignments"][1] = json!({"point": [15.0, -8.0], "materialName": "Sand"});
    assert_issue(
        &d,
        "/regionAssignments/1/materialName",
        "unknown-material",
        Severity::Error,
    );
    d["regionAssignments"][1] = json!({"point": [50.0, -8.0], "materialName": "Clay"});
    assert_issue(
        &d,
        "/regionAssignments/1/point",
        "assignment-outside-model",
        Severity::Error,
    );
}

#[test]
fn a_legacy_boundary_material_name() {
    let mut d = base();
    d.as_object_mut().unwrap().remove("regionAssignments");
    d["materialBoundaries"][0]["materialName"] = json!("Clay");
    assert_issue(
        &d,
        "/materialBoundaries/0/materialName",
        "legacy-region-assignment",
        Severity::Error,
    );
    // with assignments it is ignored: a warning
    let mut d = base();
    d["materialBoundaries"][0]["materialName"] = json!("Clay");
    assert_issue(
        &d,
        "/materialBoundaries/0/materialName",
        "deprecated",
        Severity::Warning,
    );
    // "" (what the app writes) is fine
    let mut d = base();
    d["materialBoundaries"][0]["materialName"] = json!("");
    assert!(validate(&d, None).is_empty());
}

#[test]
fn follow_boundary_true_means_no_free_water() {
    let mut d = base();
    d["waterTable"] =
        json!({"mode": "custom", "value": [[0.0, -3.0], [34.0, -3.0]], "followBoundary": true});
    assert_issue(
        &d,
        "/waterTable/followBoundary",
        "follow-boundary-inverted",
        Severity::Warning,
    );
    d["waterTable"]["freeWater"] = json!(true);
    assert_issue(
        &d,
        "/waterTable/freeWater",
        "conflicting-free-water",
        Severity::Error,
    );
    // what the app writes for free water: no issue
    d["waterTable"] =
        json!({"mode": "custom", "value": [[0.0, -3.0], [34.0, -3.0]], "followBoundary": false});
    assert!(
        validate(&d, None).is_empty(),
        "{}",
        show(&validate(&d, None))
    );
}

#[test]
fn no_saturated_unit_weight_below_the_water() {
    let mut d = base();
    d["materials"][1]["model"]
        .as_object_mut()
        .unwrap()
        .remove("unitWeightSat");
    assert_issue(
        &d,
        "/materials/1/model/unitWeightSat",
        "missing-unit-weight-sat",
        Severity::Warning,
    );
    // the crust is above the water: nothing for it
    assert!(!has(
        &validate(&d, None),
        "/materials/0/model/unitWeightSat",
        "missing-unit-weight-sat"
    ));
}

#[test]
fn an_interior_boundary_that_stops_short() {
    let mut d = base();
    d["materialBoundaries"][0]["coordinates"] = json!([[-0.05, -1.5], [10.0, -1.5]]);
    assert_issue(
        &d,
        "/materialBoundaries/0",
        "dangling-boundary",
        Severity::Error,
    );
}

#[test]
fn loads_limits_and_water_outside_the_model() {
    let mut d = base();
    d["udls"][0] = json!({"magnitude": 20.0, "x1": 40.0, "x2": 45.0});
    assert_issue(&d, "/udls/0", "outside-model", Severity::Error);
    d["udls"][0] = json!({"magnitude": 20.0, "x1": 30.0, "x2": 45.0});
    assert_issue(&d, "/udls/0/x2", "outside-model", Severity::Warning);
    d["lineLoads"][0]["x"] = json!(-5.0);
    assert_issue(&d, "/lineLoads/0/x", "outside-model", Severity::Error);
    d["analysisLimits"]["exitRightX"] = json!(60.0);
    assert_issue(
        &d,
        "/analysisLimits/exitRightX",
        "outside-model",
        Severity::Warning,
    );
    d["waterTable"]["value"] = json!([[-10.0, -3.0], [20.0, -3.0]]);
    assert_issue(
        &d,
        "/waterTable/value/0",
        "outside-model",
        Severity::Warning,
    );
    assert_issue(
        &d,
        "/waterTable/value",
        "water-line-short",
        Severity::Warning,
    );
}

#[test]
fn unknown_keys_and_types_have_their_paths() {
    let mut d = base();
    let m = d["materials"][1]["model"].as_object_mut().unwrap();
    m.remove("undrainedShearStrength");
    m.insert("su".into(), json!(18.0));
    let issues = validate(&d, None);
    assert!(
        has(&issues, "/materials/1/model/su", "unknown-key"),
        "{}",
        show(&issues)
    );
    assert!(
        has(
            &issues,
            "/materials/1/model/undrainedShearStrength",
            "missing-key"
        ),
        "{}",
        show(&issues)
    );

    let mut d = base();
    d["materials"][0]["model"]["cohesion"] = json!("5");
    d["regionAssignments"][0]["material"] = json!("Crust");
    d["materials"][1]["model"]["kind"] = json!("undrianed");
    let issues = validate(
        &d,
        Some(&json!({"slices": 25.5, "method": "bishop", "searchMethod": "grid"})),
    );
    for (path, code) in [
        ("/materials/0/model/cohesion", "type"),
        ("/regionAssignments/0/material", "unknown-key"),
        ("/materials/1/model/kind", "enum"),
        ("/options/slices", "type"),
        ("/options/method", "enum"),
        ("/options/searchMethod", "enum"),
    ] {
        assert!(
            has(&issues, path, code),
            "{code} at {path}:\n{}",
            show(&issues)
        );
    }
    // a top-level key the engine does not know
    let mut d = base();
    d["regionAssigments"] = json!([]);
    assert_issue(&d, "/regionAssigments", "unknown-key", Severity::Error);
    let msg = validate(&d, None)
        .into_iter()
        .find(|i| i.code == "unknown-key")
        .unwrap()
        .message;
    assert!(msg.contains("regionAssignments"), "{msg}");
}

#[test]
fn a_document_has_paths_under_definition_and_options() {
    let doc = json!({
        "format": "cslope-analysis",
        "formatVersion": 1,
        "definition": base(),
        "options": {"method": "Morgenstern-Price", "slices": 30}
    });
    assert!(
        validate(&doc, None).is_empty(),
        "{}",
        show(&validate(&doc, None))
    );
    let mut bad = doc.clone();
    bad["definition"]["materials"][0]["model"]["frictionAngel"] = json!(30);
    bad["options"]["slices"] = json!("30");
    bad["formatVersion"] = json!(2);
    let issues = validate(&bad, None);
    for (path, code) in [
        ("/definition/materials/0/model/frictionAngel", "unknown-key"),
        ("/options/slices", "type"),
        ("/formatVersion", "range"),
    ] {
        assert!(
            has(&issues, path, code),
            "{code} at {path}:\n{}",
            show(&issues)
        );
    }
    // options given apart replace the document's
    let issues = validate(&doc, Some(&json!({"slices": 1.5})));
    assert!(has(&issues, "/options/slices", "type"), "{}", show(&issues));
}

#[test]
fn engine_errors_are_reported() {
    let d = base();
    let issues = validate(&d, Some(&json!({"tolerance": 0})));
    assert!(
        issues.iter().any(|i| i.code == "engine-error"),
        "{}",
        show(&issues)
    );
    // a count outside its range, which the engine would clamp
    let issues = validate(&d, Some(&json!({"slices": 1, "iterations": 100})));
    assert!(
        has(&issues, "/options/slices", "range"),
        "{}",
        show(&issues)
    );
    assert!(
        has(&issues, "/options/iterations", "range"),
        "{}",
        show(&issues)
    );
    let mut d = base();
    d["materials"][1]["model"]["undrainedShearStrength"] = json!(-1.0);
    assert_issue(
        &d,
        "/materials/1/model",
        "invalid-material-model",
        Severity::Error,
    );
    let mut d = base();
    d["materials"][1]["name"] = json!("Crust");
    assert_issue(
        &d,
        "/materials/1/name",
        "duplicate-material-name",
        Severity::Error,
    );
}

#[test]
fn the_built_in_schema_is_the_generated_one() {
    // (tools/schema.ts writes the files; its --check in CI covers every
    // schema and the Python stubs)
    let generated = cslope_engine::types::schema::generate();
    assert_eq!(
        Some(cslope_engine::types::schema::document_schema()),
        generated
            .get("analysis-document")
            .map(cslope_engine::types::schema::without_descriptions)
            .as_ref(),
        "packages/engine/schema/analysis-document.json is stale: run `bun packages/engine-rs/tools/schema.ts`"
    );
}

#[test]
fn a_water_table_without_a_mode_is_reported() {
    let mut d = base();
    d["waterTable"] = json!({"value": [[0.0, 10.0], [34.0, 4.0]]});
    assert_issue(&d, "/waterTable/mode", "missing-key", Severity::Error);
    assert_issue(
        &d,
        "/waterTable/mode",
        "water-table-ignored",
        Severity::Error,
    );
    d["waterTable"]["mode"] = json!("phreatic");
    assert_issue(
        &d,
        "/waterTable/mode",
        "water-table-ignored",
        Severity::Error,
    );
    d["waterTable"] = json!({"mode": "custom"});
    assert_issue(&d, "/waterTable/value", "missing-key", Severity::Error);
}

#[test]
fn a_water_line_drawn_right_to_left_reads_as_left_to_right() {
    // the line rises to the left, above the crust's bottom at x = 0
    let mut forward = base();
    forward["waterTable"]["value"] = json!([[0.0, -1.0], [34.0, -3.0]]);
    let mut reversed = base();
    reversed["waterTable"]["value"] = json!([[34.0, -3.0], [0.0, -1.0]]);
    for d in [&forward, &reversed] {
        assert_issue(
            d,
            "/materials/0/model/unitWeightSat",
            "missing-unit-weight-sat",
            Severity::Warning,
        );
    }
    let codes = |d: &Value| {
        validate(d, None)
            .into_iter()
            .map(|i| (i.path, i.code))
            .collect::<Vec<_>>()
    };
    assert_eq!(codes(&forward), codes(&reversed));
}

#[test]
fn further_water_lines_take_the_main_lines_free_water() {
    use cslope_engine::types::{WaterTableDefinition, WaterTableEntry};
    let entry: WaterTableEntry =
        serde_json::from_value(json!({"id": "a", "coordinates": [[0, 1], [10, 1]]})).unwrap();
    assert!(entry.follows_boundary(None)); // clipped, as before
    assert!(!entry.follows_boundary(Some(true))); // free water, as the main line
    assert!(entry.follows_boundary(Some(false)));
    let own: WaterTableEntry = serde_json::from_value(
        json!({"id": "a", "coordinates": [[0, 1], [10, 1]], "followBoundary": true}),
    )
    .unwrap();
    assert!(own.follows_boundary(Some(true))); // its own setting wins (what the app writes)
    let main: WaterTableDefinition =
        serde_json::from_value(json!({"mode": "height", "value": 1, "freeWater": true})).unwrap();
    assert_eq!(main.follows_boundary(), Some(false));
}

fn warning_message(def: &Value, options: Option<&Value>, path: &str, code: &str) -> String {
    let issues = validate(def, options);
    let i = issues
        .iter()
        .find(|i| i.path == path && i.code == code)
        .unwrap_or_else(|| panic!("no {code} at {path}:\n{}", show(&issues)));
    assert_eq!(i.severity, Severity::Warning);
    i.message.clone()
}

#[test]
fn objects_that_cannot_act_are_named() {
    // (#263) the base model has none
    let mut d = base();
    assert!(!validate(&d, None)
        .iter()
        .any(|i| ["zero-length", "above-ground"].contains(&i.code.as_str())));
    d["reinforcements"] = json!([
        {"type": "anchor", "x1": 60.0, "y1": -2.0, "x2": 80.0, "y2": -5.0, "tensileCapacity": 100.0, "spacing": 2.0},
        {"type": "anchor", "x1": 14.0, "y1": -2.0, "x2": 14.0, "y2": -2.0, "tensileCapacity": 100.0, "spacing": 2.0},
        {"type": "anchor", "x1": 14.0, "y1": -2.0, "x2": 4.0, "y2": -5.0, "tensileCapacity": 100.0, "spacing": 2.0},
        // both ends outside, crossing the model
        {"type": "anchor", "x1": -5.0, "y1": -6.0, "x2": 40.0, "y2": -6.0, "tensileCapacity": 100.0, "spacing": 2.0}
    ]);
    assert_eq!(
        warning_message(&d, None, "/reinforcements/0", "outside-model"),
        "The reinforcement element from (60, -2) to (80, -5) lies outside the model: it has no effect."
    );
    assert_eq!(
        warning_message(&d, None, "/reinforcements/1", "zero-length"),
        "The reinforcement element from (14, -2) to (14, -2) has no length: it has no effect."
    );
    let issues = validate(&d, None);
    for i in [2, 3] {
        assert!(
            !issues
                .iter()
                .any(|x| x.path == format!("/reinforcements/{i}")),
            "{}",
            show(&issues)
        );
    }
    let mut d = base();
    d["piles"] = json!([{"type": "pile", "x1": 60.0, "y1": 0.0, "x2": 60.0, "y2": -8.0, "mode": "user-force", "force": 50.0, "spacing": 2.0}]);
    assert!(warning_message(&d, None, "/piles/0", "outside-model")
        .starts_with("The pile from (60, 0) to (60, -8) lies outside the model"));
    let mut d = base();
    d["materialBoundaries"]
        .as_array_mut()
        .unwrap()
        .push(json!({"coordinates": [[0.0, 5.0], [34.0, 5.0]]}));
    assert!(
        warning_message(&d, None, "/materialBoundaries/1", "outside-model")
            .ends_with("lies outside the model: it divides nothing.")
    );
    // an inclined line load in the air; a vertical one (y changes nothing
    // for it), and one on or below the ground, are not reported
    let mut d = base();
    d["lineLoads"][0]["y"] = json!(6.0);
    assert!(!validate(&d, None).iter().any(|i| i.code == "above-ground"));
    d["lineLoads"][0]["angle"] = json!(30.0);
    assert_eq!(
        warning_message(&d, None, "/lineLoads/0/y", "above-ground"),
        "The line load at x = 2 acts at y = 6, above the ground there (y = 0): the moment of its horizontal part is taken from that point. Leave y out for a load on the ground."
    );
    d["lineLoads"][0]["y"] = json!(-1.0);
    assert!(!validate(&d, None).iter().any(|i| i.code == "above-ground"));
    // a negative load acts as a positive one: named, with the size it runs as
    let mut d = base();
    assert!(!validate(&d, None).iter().any(|i| i.code == "negative-load"));
    d["lineLoads"][0]["magnitude"] = json!(-12.5);
    assert_eq!(
        warning_message(&d, None, "/lineLoads/0/magnitude", "negative-load"),
        "The line load is negative (-12.5 kN/m): the engine reads its size, 12.5 kN/m. For a load acting the other way, turn its angle (lineLoads[0].angle) by 180°."
    );
    d["udls"] = json!([{ "magnitude": -20.0, "x1": 1.0, "x2": 3.0 }]);
    assert_eq!(
        warning_message(&d, None, "/udls/0/magnitude", "negative-load"),
        "The distributed load is negative (-20 kPa): the engine reads its size, 20 kPa. An upward distributed load cannot be modeled."
    );
}

#[test]
fn water_that_is_lost_without_a_line_is_named() {
    // a rapid drawdown without a line before it is no drawdown
    let mut d = base();
    for line in [json!([]), json!([[0.0, -1.0]])] {
        d["rapidDrawdown"] = json!({ "waterBefore": line });
        assert_issue(
            &d,
            "/rapidDrawdown/waterBefore",
            "too-few-points",
            Severity::Error,
        );
    }
    d["rapidDrawdown"] = json!({ "waterBefore": [[0.0, -1.0], [20.0, -1.0]] });
    assert!(
        warning_message(&d, None, "/rapidDrawdown/waterBefore", "water-line-short")
            .starts_with("The line spans x 0 to 20, not the whole model")
    );
    d["rapidDrawdown"] = json!({ "waterBefore": [[0.0, -1.0], [34.0, -1.0]] });
    assert!(!validate(&d, None)
        .iter()
        .any(|i| i.path.starts_with("/rapidDrawdown")));

    // a waternet whose lines name a head line that is not there
    let mut d = base();
    d.as_object_mut().unwrap().remove("waterTable");
    d["waternet"] = json!({
        "headLines": [{ "id": "h", "points": [[0.0, -3.0], [34.0, -3.0]] }],
        "referenceLines": [
            { "points": [[0.0, -8.0], [34.0, -8.0]], "topHeadLineId": "h", "bottomHeadLineId": "h" }
        ],
        "phreaticLineId": "h",
    });
    let none = |d: &Value| {
        !validate(d, None)
            .iter()
            .any(|i| i.path.starts_with("/waternet"))
    };
    assert!(none(&d));
    let mut wrong = d.clone();
    wrong["waternet"]["phreaticLineId"] = json!("H");
    assert_eq!(
        warning_message(&wrong, None, "/waternet/phreaticLineId", "unknown-head-line"),
        "No entry of headLines has the id \"H\": it gives no head, and the pore pressure is 0 where no other line gives one."
    );
    for key in ["topHeadLineId", "bottomHeadLineId"] {
        let mut wrong = d.clone();
        wrong["waternet"]["referenceLines"][0][key] = json!("x");
        warning_message(
            &wrong,
            None,
            &format!("/waternet/referenceLines/0/{key}"),
            "unknown-head-line",
        );
    }
    // one point is a level head line
    let mut level = d.clone();
    level["waternet"]["headLines"][0]["points"] = json!([[0.0, -3.0]]);
    assert!(!has(
        &validate(&level, None),
        "/waternet/headLines/0/points",
        "too-few-points"
    ));
    let mut wrong = d.clone();
    wrong["waternet"]["headLines"][0]["points"] = json!([]);
    warning_message(
        &wrong,
        None,
        "/waternet/headLines/0/points",
        "too-few-points",
    );
    // (a head line nothing names gives nothing either way)
    let mut unused = d.clone();
    unused["waternet"]["headLines"]
        .as_array_mut()
        .unwrap()
        .push(json!({ "id": "unused", "points": [] }));
    assert!(none(&unused));
    wrong["waternet"]["referenceLines"][0]["points"] = json!([[0.0, -8.0]]);
    warning_message(
        &wrong,
        None,
        "/waternet/referenceLines/0/points",
        "too-few-points",
    );
}

#[test]
fn finite_element_settings_the_analysis_refuses_are_named() {
    let settings = |enabled: bool, size: f64| {
        let mut fem = serde_json::to_value(cslope_engine::types::default_fem_settings()).unwrap();
        fem["enabled"] = json!(enabled);
        fem["elementSize"] = json!(size);
        json!({ "method": "Bishop", "fem": fem })
    };
    let found = |options: &Value| {
        validate(&base(), Some(options))
            .into_iter()
            .find(|i| i.path == "/options/fem")
            .map(|i| (i.severity, i.code, i.message))
    };
    let text = "Finite element settings: the element size (elementSize) must be a positive number of metres, not 0.";
    let code = "fem-settings".to_string();
    assert_eq!(
        found(&settings(true, 0.0)),
        Some((Severity::Error, code.clone(), text.to_string()))
    );
    assert_eq!(
        found(&settings(false, 0.0)),
        Some((Severity::Warning, code, text.to_string()))
    );
    assert_eq!(found(&settings(true, 0.5)), None);
}

#[test]
fn an_earlier_stage_that_cannot_be_meant_is_named() {
    let mut d = base();
    d["materials"][1]["model"] = json!({ "kind": "shansep", "unitWeight": 16.5, "unitWeightSat": 17.0, "ratio": 0.3, "exponent": 0.8, "pop": 10.0, "yieldFromEarlierStage": true });
    assert_eq!(
        warning_message(&d, None, "/materials/1/model/yieldFromEarlierStage", "missing-earlier-stage"),
        "Material \"Clay\" takes its yield stress from an earlier stage, but the model has no earlierStage: its own OCR, POP or yield stress is used."
    );
    // only a material that asks for the stage is named, above the water too
    let none = |d: &Value| {
        !validate(d, None)
            .iter()
            .any(|i| i.code == "missing-earlier-stage")
    };
    let mut other = d.clone();
    other["materials"][1]["model"]["yieldFromEarlierStage"] = json!(false);
    assert!(none(&other));
    other["materials"][1]["model"]
        .as_object_mut()
        .unwrap()
        .remove("yieldFromEarlierStage");
    assert!(none(&other));
    let mut above = d["materials"][1]["model"].clone();
    above.as_object_mut().unwrap().remove("unitWeightSat");
    other["materials"][1]["model"]["aboveWater"] = above;
    warning_message(
        &other,
        None,
        "/materials/1/model/aboveWater/yieldFromEarlierStage",
        "missing-earlier-stage",
    );
    // the stage's own warnings (a negative load) are left out
    let mut stage = d.clone();
    stage.as_object_mut().unwrap().remove("analysisLimits");
    stage["lineLoads"][0]["magnitude"] = json!(-10.0);
    d["earlierStage"] = stage;
    let issues = validate(&d, None);
    assert!(
        !issues
            .iter()
            .any(|i| i.path.contains("tage") || i.severity == Severity::Error),
        "{}",
        show(&issues)
    );
    // a region of the stage without a material takes the first: a warning,
    // since the model ran and must still run
    d["earlierStage"]["regionAssignments"]
        .as_array_mut()
        .unwrap()
        .pop();
    assert!(warning_message(
        &d,
        None,
        "/earlierStage/regionAssignments",
        "unassigned-region"
    )
    .starts_with("Earlier stage: The region at"));
    let issues = validate(&d, None);
    assert!(
        !issues.iter().any(|i| i.severity == Severity::Error),
        "{}",
        show(&issues)
    );
}

#[test]
fn a_minimum_distance_longer_than_the_engine_uses_is_named() {
    // (#258) the ground is 34 m long: more than 30.6 m is cut to it
    let d = base();
    assert_eq!(
        warning_message(&d, Some(&json!({"minFailureDist": 1000.0})), "/options/minFailureDist", "min-distance-capped"),
        "The minimum entry–exit distance 1000 m is longer than 0.9 × the length of the ground: 30.6 m is used."
    );
    assert!(!validate(&d, Some(&json!({"minFailureDist": 30.0})))
        .iter()
        .any(|i| i.code == "min-distance-capped"));
}

#[test]
fn interslice_data_points_that_make_no_function_are_named() {
    // (#260)
    let d = base();
    let with = |points: Value| json!({"intersliceFunction": "data-point-specified", "intersliceDataPoints": points});
    for (points, part) in [
        (json!([]), "so the half-sine function is used"),
        (json!([[0.0, 1.0]]), "it needs at least two"),
        (
            json!([[-3.0, 1.0], [7.0, 1.0]]),
            "x = -3 is outside 0 to 1 (the position between entry and exit) and is moved to the nearest end",
        ),
        (
            json!([[0.5, 1.0], [0.2, 0.5]]),
            "the points are sorted by x",
        ),
        (
            json!([[0.0, -1.0], [1.0, 2.0]]),
            "the value -1 is negative and is taken as 0",
        ),
    ] {
        let m = warning_message(
            &d,
            Some(&with(points)),
            "/options/intersliceDataPoints",
            "interslice-data-points",
        );
        assert!(m.contains(part), "{m}");
    }
    let fine = validate(&d, Some(&with(json!([[0.0, 0.5], [0.5, 1.0], [1.0, 0.5]]))));
    assert!(
        !fine.iter().any(|i| i.code == "interslice-data-points"),
        "{}",
        show(&fine)
    );
    // not for another function, whatever the points
    let other = validate(
        &d,
        Some(&json!({"intersliceFunction": "half-sine", "intersliceDataPoints": []})),
    );
    assert!(!other.iter().any(|i| i.code == "interslice-data-points"));
}

// ── an outline that crosses itself ───────────────────────────────

const OUTLINE: [[f64; 2]; 6] = [
    [0., -5.],
    [0., 10.],
    [10., 10.],
    [30., 0.],
    [45., 0.],
    [45., -5.],
];

/// The outline with `more` points put in before point `at`.
fn outline_with(at: usize, more: &[[f64; 2]]) -> Vec<[f64; 2]> {
    let mut r = OUTLINE.to_vec();
    r.splice(at..at, more.iter().copied());
    r
}

#[test]
fn an_outline_that_crosses_itself_is_a_warning() {
    let def = |ring: &[[f64; 2]]| {
        json!({
            "coordinates": ring,
            "materials": [{ "name": "A", "model": { "kind": "mohr-coulomb", "unitWeight": 19, "cohesion": 8, "frictionAngle": 28 } }],
        })
    };
    assert!(validate(&def(&OUTLINE), None).is_empty());
    // two points of the ground in the wrong order: the only issue
    let mut r = OUTLINE;
    r.swap(1, 2);
    let issues = validate(&def(&r), None);
    assert_eq!(issues.len(), 1, "{}", show(&issues));
    assert_eq!(
        warning_message(&def(&r), None, "/coordinates", "outline-crosses-itself"),
        "The exterior boundary crosses itself near (8.182, 7.273): the ground surface and the regions are not what its points show, and the factor of safety is not reliable. Check the order and the position of its points."
    );
    // every swap of two points but the two that leave a simple outline
    for i in 0..6 {
        for j in i + 1..6 {
            let mut r = OUTLINE;
            r.swap(i, j);
            let found = validate(&def(&r), None)
                .iter()
                .any(|i| i.code == "outline-crosses-itself");
            assert_eq!(found, ![(2, 3), (3, 4)].contains(&(i, j)), "swap {i} {j}");
        }
    }
}

#[test]
fn an_outline_that_only_touches_itself_does_not_cross_itself() {
    // closed; a repeated point; an edge run back along itself; rounding
    for ring in [
        outline_with(6, &[OUTLINE[0]]),
        outline_with(3, &[OUTLINE[2]]),
        outline_with(3, &[[20., 5.], [20., 8.], [20., 5.]]),
        outline_with(
            3,
            &[
                [20., 5.],
                [20.001, 5.001],
                [20.001, 4.999],
                [19.999, 5.0005],
            ],
        ),
        // a notch whose bottom touches the base from above, or runs along it
        outline_with(4, &[[38., 0.], [40., -5.], [42., 0.]]),
        outline_with(4, &[[38., 0.], [39., -5.], [41., -5.], [42., 0.]]),
    ] {
        assert_eq!(outline_crossing(&ring), None, "{ring:?}");
    }
}

#[test]
fn an_outline_that_crosses_an_edge_at_one_of_its_points_crosses_itself() {
    // the ground goes down through the base and up again, with a point on
    // the base itself (points on a grid): both ways round, any first point
    let one = outline_with(4, &[[36., -5.], [38., -8.], [40., -5.]]);
    // or with several: a stretch along the base, nearly repeated points
    let run = outline_with(
        4,
        &[[35., -5.], [36., -5.], [38., -8.], [40., -5.], [41., -5.]],
    );
    let near = 1e-9;
    let twice = outline_with(
        4,
        &[
            [36., -5.],
            [36. + near, -5.],
            [38., -8.],
            [40., -5.],
            [40. + near, -5.],
        ],
    );
    for ring in [one, run, twice] {
        for k in 0..ring.len() {
            let mut r = ring.clone();
            r.rotate_left(k);
            for r in [r.clone(), r.into_iter().rev().collect()] {
                let [x, y] = outline_crossing(&r).unwrap_or_else(|| panic!("{r:?}"));
                assert!((35. ..=41.).contains(&x) && y == -5., "{x}, {y}");
            }
        }
    }
}

#[test]
fn the_crossing_of_an_outline_is_found_as_by_every_pair_of_its_edges() {
    let mut seed = 1u32;
    let mut random = || {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        f64::from(seed >> 8) / f64::from(1u32 << 24)
    };
    let mut crossed = 0;
    for _ in 0..2000 {
        // points round a circle, their radii and angles moved at random
        let n = 5 + (random() * 8.0) as usize;
        let shake = random() * 5.0;
        let ring: Vec<[f64; 2]> = (0..n)
            .map(|i| {
                let a = (i as f64 + shake * random()) / n as f64 * std::f64::consts::TAU;
                let r = 5.0 + 5.0 * random();
                [r * a.cos(), r * a.sin()]
            })
            .collect();
        let side = |p: [f64; 2], q: [f64; 2], r: [f64; 2]| {
            (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]) > 0.0
        };
        let crosses = (0..n).any(|i| {
            (i + 2..n).any(|j| {
                let (a, b, c, d) = (ring[i], ring[i + 1], ring[j], ring[(j + 1) % n]);
                (i > 0 || j < n - 1)
                    && side(a, b, c) != side(a, b, d)
                    && side(c, d, a) != side(c, d, b)
            })
        });
        assert_eq!(outline_crossing(&ring).is_some(), crosses, "{ring:?}");
        crossed += usize::from(crosses);
    }
    assert!((500..1500).contains(&crossed), "{crossed}");
}

#[test]
fn no_verification_problem_has_an_outline_that_crosses_itself() {
    let v = golden();
    let cases = v["cases"].as_array().unwrap();
    assert!(cases.len() > 80);
    for c in cases {
        assert!(
            !validate(&c["definition"], None)
                .iter()
                .any(|i| i.code == "outline-crosses-itself"),
            "{}",
            c["id"]
        );
    }
}
