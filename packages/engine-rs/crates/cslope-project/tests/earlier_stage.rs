//! Reading a project's earlier stage (`normalizeEarlierStage`): what is
//! kept and what is left out.

use cslope_engine::types::SlopeDefinition;
use cslope_project::{
    definition_to_model, normalize_for_run, read_model_with_notes, DefinitionModelInfo, ModelEntry,
    ReadOptions,
};
use serde_json::{json, Value};

fn definition(material: Value) -> Value {
    json!({
        "coordinates": [[0, 0], [0, 15], [15, 15], [35, 5], [50, 5], [50, 0]],
        "materials": [
            {"name": "Clay", "model": {"kind": "undrained", "unitWeight": 18, "undrainedShearStrength": 30}},
            {"name": "Sand", "model": material},
        ],
    })
}

fn model_with_stage(material: Value) -> Value {
    let sand =
        json!({"kind": "mohr-coulomb", "unitWeight": 19, "cohesion": 0, "frictionAngle": 33});
    let def: SlopeDefinition = serde_json::from_value(definition(sand)).unwrap();
    let info = DefinitionModelInfo {
        id: "m".into(),
        name: "Section".into(),
        options: None,
    };
    let mut raw = definition_to_model(&def, &info).unwrap().to_json();
    raw["earlierStage"] = definition(material);
    raw
}

fn stage_materials(m: &ModelEntry) -> Vec<String> {
    let v = m.clone().to_json();
    let list = v["earlierStage"]["materials"].as_array();
    list.into_iter()
        .flatten()
        .map(|m| m["name"].as_str().unwrap().to_string())
        .collect()
}

/// Points an old file may hold (φ of 90° or more, γ above 500 kN/m³) get a
/// warning when analysed; the stage and its material stay.
#[test]
fn a_stage_with_unusual_spatial_points_is_kept() {
    let spatial = json!({"kind": "spatial-mohr-coulomb", "unitWeight": 19, "dataPoints": [[0, 0, 1, 95, 600]]});
    let m = normalize_for_run(&model_with_stage(spatial)).unwrap();
    assert_eq!(stage_materials(&m), ["Clay", "Sand"]);
}

/// A material that is left out, and a stage left out with it, is named with
/// the reason (the app's readers say the same,
/// packages/desktop/src/store/earlier-stage-notes.test.ts).
#[test]
fn a_stage_material_that_is_left_out_is_named() {
    let options = ReadOptions {
        strict: false,
        today: "2026-12-26",
    };
    let bad =
        json!({"kind": "mohr-coulomb", "unitWeight": 19, "cohesion": -5, "frictionAngle": 33});
    let raw = model_with_stage(bad);
    let (m, notes) = read_model_with_notes(&raw, &options).unwrap();
    assert_eq!(stage_materials(&m), ["Clay"]);
    assert_eq!(notes.len(), 1, "{notes:?}");
    assert!(
        notes[0].starts_with("The earlier stage's material \"Sand\" was left out: ")
            && notes[0].contains("ohesion"),
        "{notes:?}"
    );

    let mut alone = raw.clone();
    alone["earlierStage"]["materials"]
        .as_array_mut()
        .unwrap()
        .remove(0);
    let (m, notes) = read_model_with_notes(&alone, &options).unwrap();
    assert!(stage_materials(&m).is_empty());
    assert_eq!(
        notes[1],
        "The earlier stage was left out: it needs an exterior boundary and a valid material."
    );

    let good =
        json!({"kind": "mohr-coulomb", "unitWeight": 19, "cohesion": 5, "frictionAngle": 33});
    let (_, notes) = read_model_with_notes(&model_with_stage(good), &options).unwrap();
    assert!(notes.is_empty());
}
