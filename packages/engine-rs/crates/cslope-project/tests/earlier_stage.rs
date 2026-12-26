//! Reading a project's earlier stage (`normalizeEarlierStage`): what is
//! kept and what is left out.

use cslope_engine::types::SlopeDefinition;
use cslope_project::{definition_to_model, normalize_for_run, DefinitionModelInfo, ModelEntry};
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
