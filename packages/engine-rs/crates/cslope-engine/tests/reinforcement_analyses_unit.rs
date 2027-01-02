//! The analyses PORTING.md deferred to the solver phase from
//! reinforcement.test.ts (reinforcement on a rigid block, large active
//! loads), reinforcement-branches.test.ts ("forces on the slices" and
//! "degenerate elements", repeated here with get_slices) and pile.test.ts
//! ("raises the FOS and resists in either orientation", the FOS of
//! lime-cement columns).
#![allow(clippy::disallowed_methods)]

mod common;
mod model_core_support;
mod solvers_support;

use cslope_engine::api::ctx::RunCtx;
use cslope_engine::api::run_analysis::run_analysis;
use cslope_engine::model::canonical::to_canonical_slope_definition;
use cslope_engine::model::reinforcement::apply_reinforcement;
use cslope_engine::model::slices::{get_slices, SliceScratch};
use cslope_engine::model::slope::{AnalysisOptionsPatch, Slope};
use cslope_engine::types::{Pile, Reinforcement, ReinforcementForce, SlopeDefinition};
use model_core_support::{close, layered, material, mc, su};
use serde_json::{json, Value};
use solvers_support::run_verification;

fn with(m: &Value, extra: Value) -> Value {
    let mut m = m.clone();
    for (k, v) in extra.as_object().unwrap() {
        m[k] = v.clone();
    }
    m
}

// ── Reinforcement on a rigid block ────────────────────────────────

// Homogeneous 10 m slope on Baker's 49.6° plane from the toe (V006): a
// rigid block, so every method gives the closed-form block solution.
const W: f64 = 600.0; // kN/m: 30 m² × 20 kN/m³

fn psi() -> f64 {
    10.0f64.atan2(8.5)
}

fn cl() -> f64 {
    30.0 * 8.5f64.hypot(10.0)
}

fn tan30() -> f64 {
    (30.0 * std::f64::consts::PI / 180.0).tan()
}

fn block(reinforcements: Value) -> Value {
    layered(
        &[[-5.0, 0.0], [0.0, 0.0], [2.5, 10.0], [20.0, 10.0]],
        -5.0,
        &[("Soil", None, mc(30.0, 30.0, 20.0))],
        json!({
            "orientation": "rtl",
            "customSurfaces": [{ "points": [[0, 0], [8.5, 10]] }],
            "customPlanesOnly": true,
            "reinforcements": reinforcements,
        }),
    )
}

/// Horizontal anchor at mid-height, crossing the plane, 100 kN/m.
fn anchor(extra: Value) -> Value {
    with(
        &json!({ "x1": 1.25, "y1": 5, "x2": 15, "y2": 5, "tensileCapacity": 100 }),
        extra,
    )
}

// Spencer returns the moment FOS where it meets the force FOS within the
// solver tolerance (0.005).
fn methods() -> [(&'static str, Value, i32); 2] {
    [
        ("Janbu", json!({}), 3),
        (
            "Morgenstern-Price",
            json!({ "intersliceFunction": "constant" }),
            2,
        ),
    ]
}

fn fos(d: Value, method: &str, o: Value) -> f64 {
    run_verification(d, method, o).0.unwrap()
}

#[test]
fn active_axial_force_closed_form() {
    let t = 100.0;
    let exact = (cl() + (W * psi().cos() + t * psi().sin()) * tan30())
        / (W * psi().sin() - t * psi().cos());
    for (m, o, digits) in methods() {
        close(fos(block(json!([anchor(json!({}))])), m, o), exact, digits);
    }
}

#[test]
fn passive_force_is_divided_by_f() {
    // F·(W sin ψ) − T cos ψ = cL + W cos ψ tan φ + (T/F) sin ψ tan φ
    let t = 100.0;
    let a = W * psi().sin();
    let b = -(t * psi().cos() + cl() + W * psi().cos() * tan30());
    let c = -t * psi().sin() * tan30();
    let exact = (-b + (b * b - 4.0 * a * c).sqrt()) / (2.0 * a);
    for (m, o, digits) in methods() {
        close(
            fos(
                block(json!([anchor(json!({ "application": "passive" }))])),
                m,
                o,
            ),
            exact,
            digits,
        );
    }
}

#[test]
fn tangent_force_acts_along_the_slip_surface() {
    let exact = (cl() + W * psi().cos() * tan30()) / (W * psi().sin() - 100.0);
    for (m, o, digits) in methods() {
        close(
            fos(
                block(json!([anchor(json!({ "direction": "tangent" }))])),
                m,
                o,
            ),
            exact,
            digits,
        );
    }
}

#[test]
fn a_passive_force_larger_than_the_driving_moment_at_f_1_still_gives_r_plus_t_over_d() {
    // Tangent, passive: F·W sin ψ − T = cL + W cos ψ tan φ.
    let t = 1500.0;
    let exact = (cl() + W * psi().cos() * tan30() + t) / (W * psi().sin());
    for (m, o, digits) in methods() {
        let d = block(json!([anchor(
            json!({ "tensileCapacity": t, "direction": "tangent", "application": "passive" })
        )]));
        close(fos(d, m, o), exact, digits);
    }
}

#[test]
fn spacing_divides_the_capacity_an_element_that_misses_the_surface_does_nothing() {
    let plain = fos(block(json!([])), "Janbu", json!({}));
    let per2 = fos(
        block(json!([anchor(
            json!({ "tensileCapacity": 200, "spacing": 2 })
        )])),
        "Janbu",
        json!({}),
    );
    close(
        per2,
        fos(block(json!([anchor(json!({}))])), "Janbu", json!({})),
        6,
    );
    // Entirely inside the sliding mass.
    close(
        fos(
            block(json!([anchor(json!({ "x2": 3 }))])),
            "Janbu",
            json!({}),
        ),
        plain,
        6,
    );
}

#[test]
fn the_movement_pulls_the_element_out_of_stable_ground_never_pushes_it() {
    // The same anchor drawn the other way round acts the same.
    let a = fos(block(json!([anchor(json!({}))])), "Janbu", json!({}));
    let b = fos(
        block(json!([{ "x1": 15, "y1": 5, "x2": 1.25, "y2": 5, "tensileCapacity": 100 }])),
        "Janbu",
        json!({}),
    );
    close(b, a, 6);
}

#[test]
fn gives_the_same_fos_mirrored() {
    let d = block(json!([anchor(json!({ "application": "passive" }))]));
    let mirror = |x: f64| 20.0 - x - 5.0;
    let mut m = d.clone();
    m["orientation"] = json!("ltr");
    let mut coords: Vec<Value> = d["coordinates"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| json!([mirror(p[0].as_f64().unwrap()), p[1]]))
        .collect();
    coords.reverse();
    m["coordinates"] = Value::Array(coords);
    m["regionAssignments"] = Value::Array(
        d["regionAssignments"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| {
                with(
                    r,
                    json!({ "point": [mirror(r["point"][0].as_f64().unwrap()), r["point"][1]] }),
                )
            })
            .collect(),
    );
    m["customSurfaces"] = json!([{ "points": [[mirror(8.5), 10], [mirror(0.0), 0]] }]);
    m["reinforcements"] = Value::Array(
        d["reinforcements"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| with(r, json!({ "x1": mirror(r["x1"].as_f64().unwrap()), "x2": mirror(r["x2"].as_f64().unwrap()) })))
            .collect(),
    );
    for (meth, o, _) in methods() {
        close(fos(m.clone(), meth, o.clone()), fos(d.clone(), meth, o), 6);
    }
}

// ── Large active loads ────────────────────────────────────────────

/// 10 m vertical cut on a 60° plane with a 500 kN/m horizontal anchor:
/// high up, the Ordinary start value is so low that the driving side
/// vanished in the first iteration and the surface was dropped.
fn wall(y: f64) -> Value {
    layered(
        &[[-5.0, 0.0], [0.0, 0.0], [0.0, 10.0], [20.0, 10.0]],
        -5.0,
        &[("S", None, mc(0.0, 30.0, 20.0))],
        json!({
            "orientation": "rtl",
            "customSurfaces": [{ "points": [[0, 0], [10.0 / (std::f64::consts::PI / 3.0).tan(), 10]] }],
            "customPlanesOnly": true,
            "reinforcements": [{ "x1": 0, "y1": y, "x2": 15, "y2": y, "tensileCapacity": 500, "application": "active" }],
        }),
    )
}

#[test]
fn force_methods_converge_from_a_low_start_value_whatever_the_anchor_height() {
    let high = run_verification(wall(9.0), "Janbu", json!({})).0.unwrap();
    let low = run_verification(wall(10.0 / 3.0), "Janbu", json!({}))
        .0
        .unwrap();
    close(high, low, 2);
    close(
        fos(
            wall(9.0),
            "Morgenstern-Price",
            json!({ "intersliceFunction": "constant" }),
        ),
        high,
        1,
    );
}

// ── reinforcement-branches.test.ts: forces on the slices ──────────

const BOUNDARY: [[f64; 2]; 6] = [
    [0.0, -10.0],
    [0.0, 10.0],
    [10.0, 10.0],
    [25.0, 0.0],
    [40.0, 0.0],
    [40.0, -10.0],
];

fn slope_of() -> Slope {
    let mut s = Slope::new();
    s.add_material(material(
        "M",
        json!({ "kind": "mohr-coulomb", "unitWeight": 19, "cohesion": 10, "frictionAngle": 30 }),
    ));
    s.set_external_boundary(&BOUNDARY).unwrap();
    s
}

fn nail() -> Value {
    json!({ "x1": 20, "y1": 3.33, "x2": 8, "y2": 0, "tensileCapacity": 150, "spacing": 1.5 })
}

fn reinf(v: Value) -> Reinforcement {
    serde_json::from_value(v).unwrap()
}

fn slices_on_circle(s: &mut Slope, n: f64) -> Vec<cslope_engine::types::Slice> {
    s.update_analysis_options(&AnalysisOptionsPatch {
        slices: Some(n),
        ..Default::default()
    })
    .unwrap();
    let ints = s
        .get_circle_external_intersection(22.0, 18.0, 18.5)
        .unwrap();
    get_slices(
        s,
        ints[0][0],
        ints[ints.len() - 1][0],
        22.0,
        18.0,
        18.5,
        None,
        &mut SliceScratch::new(),
    )
    .unwrap()
}

fn forces_for(r: Value) -> Vec<ReinforcementForce> {
    let mut s = slope_of();
    s.set_reinforcements(&[reinf(r)]).unwrap();
    slices_on_circle(&mut s, 30.0)
        .iter()
        .flat_map(|q| q.reinforcement_forces.clone().unwrap_or_default())
        .collect()
}

#[test]
fn axial_tangent_and_bisector_directions_on_the_slices() {
    let axial = forces_for(with(&nail(), json!({ "direction": "axial" })))[0].clone();
    let tangent = forces_for(with(&nail(), json!({ "direction": "tangent" })))[0].clone();
    let bis = forces_for(with(&nail(), json!({ "direction": "bisector" })))[0].clone();
    for f in [&axial, &tangent, &bis] {
        close(f.fx.hypot(f.fy), f.force, 9);
    }
    // Along the sum of the two unit vectors.
    let u = |f: &ReinforcementForce| [f.fx / f.force, f.fy / f.force];
    let (sx, sy) = (u(&axial)[0] + u(&tangent)[0], u(&axial)[1] + u(&tangent)[1]);
    let [bx, by] = u(&bis);
    close(bx * sy - by * sx, 0.0, 9);
    assert!(bx * sx + by * sy > 0.0);
    // All pull back against the sliding direction (+x).
    for f in [&axial, &tangent, &bis] {
        assert!(f.fx < 0.0);
    }
}

#[test]
fn a_passive_element_the_movement_would_push_misses_the_surface_or_has_no_length_carries_nothing() {
    let passive = |v: Value| with(&v, json!({ "application": "passive" }));
    // Pointing down-slope out of the mass: compressed by the movement.
    assert!(forces_for(passive(
        json!({ "x1": 20, "y1": 3.33, "x2": 34, "y2": -6, "tensileCapacity": 100 })
    ))
    .is_empty());
    assert!(forces_for(passive(
        json!({ "x1": 35, "y1": -1, "x2": 38, "y2": -3, "tensileCapacity": 100 })
    ))
    .is_empty());
    assert!(forces_for(passive(
        json!({ "x1": 20, "y1": 0, "x2": 20, "y2": 0, "tensileCapacity": 100 })
    ))
    .is_empty());
    // Zero capacity.
    assert!(forces_for(passive(with(&nail(), json!({ "tensileCapacity": 0 })))).is_empty());
}

#[test]
fn an_active_element_the_movement_would_push_carries_its_force_one_that_misses_carries_nothing() {
    // Pointing down-slope out of the mass: a prestressed anchor still acts
    // (issue #143), along itself.
    let f = forces_for(json!({ "x1": 20, "y1": 3.33, "x2": 34, "y2": -6, "tensileCapacity": 100 }));
    assert_eq!(f.len(), 1);
    close(f[0].force, 100.0, 12);
    close(f[0].fy / f[0].fx, -9.33 / 14.0, 9);
    assert!(
        forces_for(json!({ "x1": 35, "y1": -1, "x2": 38, "y2": -3, "tensileCapacity": 100 }))
            .is_empty()
    );
    assert!(
        forces_for(json!({ "x1": 20, "y1": 0, "x2": 20, "y2": 0, "tensileCapacity": 100 }))
            .is_empty()
    );
    assert!(forces_for(with(&nail(), json!({ "tensileCapacity": 0 }))).is_empty());
}

#[test]
fn an_element_within_2_degrees_of_the_normal_to_the_base_carries_its_force() {
    // the circle's lowest point is (22, −0.5), its base level there
    let at = |deg: f64, application: &str| {
        let t = deg * std::f64::consts::PI / 180.0;
        // through the lowest point, tilted deg from the vertical: the lower end towards +x
        forces_for(json!({
            "x1": 22.0 - 6.0 * t.sin(), "y1": -0.5 + 6.0 * t.cos(),
            "x2": 22.0 + 6.0 * t.sin(), "y2": -0.5 - 6.0 * t.cos(), "tensileCapacity": 100,
            "application": application,
        }))
    };
    assert_eq!(at(0.0, "passive").len(), 1);
    // (the slice base there is within about 1° of level)
    assert!(at(6.0, "passive").is_empty());
    // Active: carried at both (issue #143).
    assert_eq!(at(0.0, "active").len(), 1);
    assert_eq!(at(6.0, "active").len(), 1);
}

// ── Elements that a slip surface crosses more than once ───────────
//
// 5 m slope at 1:2 in undrained clay (su = 20 kPa, γ = 18 kN/m³) and the
// circle (2, 11), R = 12, whose mass moves towards −x. With φ = 0 moment
// equilibrium about the centre alone gives F: the clay resists with
// su·R·L (L the arc between the ground at x = 2 − √23 and 2 + √108) and the
// weight drives with γ ∫ (x − 2) h dx = 2355.0 kNm/m. A horizontal element
// at y = −0.5 crosses the circle at x = 2 ∓ √(144 − 11.5²): both its ends
// are in stable ground, and the 6.856 m between lie in the mass.

const M_WEIGHT: f64 = 2355.0;
const ARM: f64 = 11.5;

fn m_clay() -> f64 {
    20.0 * 144.0 * ((108.0f64.sqrt() / 12.0).asin() + (23.0f64.sqrt() / 12.0).asin())
}

fn inside() -> f64 {
    2.0 * (144.0 - ARM * ARM).sqrt()
}

/// x of the right (`side` 1) and left (−1) crossing.
fn crossing(side: f64) -> f64 {
    2.0 + side * inside() / 2.0
}

fn clay_slope(elements: Value, extra: Value) -> Value {
    with(
        &json!({
            "coordinates": [[-15, -12], [-15, 0], [0, 0], [10, 5], [35, 5], [35, -12]],
            "materials": [{ "name": "Clay", "model": { "kind": "undrained", "unitWeight": 18, "undrainedShearStrength": 20 } }],
            "orientation": "rtl",
            "customSearchPlanes": [{ "cx": 2, "cy": 11, "radius": 12 }],
            "customPlanesOnly": true,
            "reinforcements": elements,
        }),
        extra,
    )
}

/// F and the forces on the critical surface as [x, fx, force], by x.
fn f_and_forces(d: Value, method: &str) -> (f64, Vec<[f64; 3]>) {
    let drawn: SlopeDefinition = serde_json::from_value(d).unwrap();
    let def = to_canonical_slope_definition(&drawn, None).unwrap();
    let r = run_analysis(
        &def,
        &serde_json::from_value(json!({ "method": method, "slices": 200 })).unwrap(),
        &mut RunCtx::default(),
    )
    .unwrap();
    let forces = r
        .critical_surface
        .unwrap()
        .reinforcement_forces
        .unwrap_or_default();
    let mut out: Vec<[f64; 3]> = forces.iter().map(|f| [f.x, f.fx, f.force]).collect();
    out.sort_by(|a, b| a[0].total_cmp(&b[0]));
    (r.min_fos, out)
}

/// The element at y = −0.5 from x = −10 to 20, T = 50 kN.
fn sheet(extra: Value) -> Value {
    with(
        &json!({ "x1": -10, "y1": -0.5, "x2": 20, "y2": -0.5, "tensileCapacity": 50, "application": "passive" }),
        extra,
    )
}

/// The element carries `force` at the right crossing alone, and F is the hand value.
fn carries(d: Value, force: f64, what: &str) {
    let hand = (m_clay() + force * ARM) / M_WEIGHT;
    let (f, forces) = f_and_forces(d, "Bishop");
    assert_eq!(forces.len(), 1, "{what}: {forces:?}");
    assert!(
        (forces[0][2] - force).abs() < 1e-3 * force,
        "{what}: {forces:?}, not {force}"
    );
    assert!(
        (f / hand - 1.0).abs() < 1e-4,
        "{what}: F {f}, by hand {hand}"
    );
}

#[test]
fn a_passive_element_crossed_twice_carries_at_most_the_pullout_inside_the_mass() {
    for (q, force, f) in [(5.0, 34.28, 1.9508), (2.0, 13.71, 1.8504)] {
        close(q * inside(), force, 2);
        close((m_clay() + q * inside() * ARM) / M_WEIGHT, f, 4);
        let bond = json!({ "kind": "bond", "strength": q });
        let bar = |extra: Value| with(&sheet(json!({ "pullout": bond })), extra);
        let of = |e: Value| clay_slope(json!([e]), json!({}));
        carries(of(bar(json!({}))), q * inside(), "as drawn");
        carries(
            of(bar(json!({ "x1": 20, "x2": -10 }))),
            q * inside(),
            "the other way round",
        );
        // an anchorage in the stable ground beyond the pushed crossing, or behind
        // the pulled one, does not reach the mass
        for ends in [
            json!({ "end1Capacity": 40 }),
            json!({ "end2Capacity": 40 }),
            json!({ "end1Capacity": 40, "end2Capacity": 40 }),
        ] {
            carries(of(bar(ends.clone())), q * inside(), "end capacities");
            let turned = with(&bar(ends), json!({ "x1": 20, "x2": -10 }));
            carries(
                of(turned),
                q * inside(),
                "end capacities, the other way round",
            );
        }
        carries(
            of(bar(json!({ "spacing": 2 }))),
            q * inside() / 2.0,
            "spacing",
        );
        // the mass moves towards +x
        let mirrored = with(
            &of(bar(json!({ "x1": 10, "x2": -20 }))),
            json!({
                "orientation": "ltr",
                "coordinates": [[-35, -12], [-35, 5], [-10, 5], [0, 0], [15, 0], [15, -12]],
                "customSearchPlanes": [{ "cx": -2, "cy": 11, "radius": 12 }],
            }),
        );
        carries(mirrored, q * inside(), "mirrored");
    }
}

#[test]
fn an_element_crossed_twice_keeps_the_other_limits() {
    let of = |extra: Value| clay_slope(json!([sheet(extra)]), json!({}));
    let bond = |q: f64| json!({ "kind": "bond", "strength": q });
    // the tensile capacity, below the bond inside the mass
    carries(of(json!({ "pullout": bond(20.0) })), 50.0, "T");
    // the pullout behind the mass: the element ends 3 m past the crossing
    let short = json!({ "pullout": bond(5.0), "x2": crossing(1.0) + 3.0 });
    carries(of(short), 15.0, "behind");
    // a bonded length that begins 2 m inside the mass
    let part = json!({ "pullout": { "kind": "bond", "strength": 5, "bondedLength": 20.0 - crossing(1.0) + 2.0 } });
    carries(of(part), 10.0, "bonded length");
    // no pullout: the element is held along its whole length
    carries(of(json!({})), 50.0, "none");
    // development over 10 m from end 1 (the side of the crossing without force)
    let dev = |l1: f64, l2: f64| json!({ "pullout": { "kind": "development", "length1": l1, "length2": l2 } });
    carries(of(dev(10.0, 4.0)), 5.0 * inside(), "development");
    // an anchorage at end 1 does not reach past the crossing without force
    carries(of(dev(0.0, 10.0)), 5.0 * inside(), "end 1 anchored");
    carries(of(dev(10.0, 0.0)), 5.0 * inside(), "end 2 anchored");
    carries(of(dev(0.0, 0.0)), 50.0, "both ends anchored");
}

#[test]
fn an_element_that_starts_on_the_slip_surface_keeps_its_end_capacity() {
    // A sheet with a plate at the toe, and circles through the toe: nothing
    // lies beyond that crossing, whichever side of it the head is drawn or
    // rounding puts it.
    let of = |cx: f64, cy: f64, x1: f64, end: f64| {
        let bar = sheet(json!({
            "x1": x1, "y1": 0, "y2": 0, "tensileCapacity": 100, "end1Capacity": end,
            "pullout": { "kind": "bond", "strength": 3 },
        }));
        let circle =
            json!({ "customSearchPlanes": [{ "cx": cx, "cy": cy, "radius": cx.hypot(cy) }] });
        f_and_forces(clay_slope(json!([bar]), circle), "Bishop")
    };
    for i in 0..12 {
        let (cx, cy) = (2.0 + 0.13 * f64::from(i), 8.0 + 0.31 * f64::from(i));
        // the plate and the bond in the mass, or the bond behind it
        let force = |end: f64| (end + 3.0 * 2.0 * cx).min(3.0 * (20.0 - 2.0 * cx));
        for end in [60.0, 10.0] {
            let (f0, _) = of(cx, cy, 0.001, end);
            for x1 in [0.001, 1e-9, 0.0, -1e-9, -0.001] {
                let (f, forces) = of(cx, cy, x1, end);
                let what = format!("circle ({cx}, {cy}), x1 {x1}, plate {end}: {forces:?}");
                assert_eq!(forces.len(), 1, "{what}");
                assert!((forces[0][2] - force(end)).abs() < 0.02, "{what}");
                assert!((f / f0 - 1.0).abs() < 1e-3, "{what}: F {f}, not {f0}");
            }
            // a head that stands out in front of the toe is out of the soil too
            let (_, forces) = of(cx, cy, -0.2, end);
            assert!((forces[0][2] - force(end)).abs() < 0.7, "{forces:?}");
        }
    }
    // from the other end, the head at the toe is end 2
    let bar = sheet(json!({
        "x1": 20, "y1": 0, "x2": 0, "y2": 0, "tensileCapacity": 100, "end2Capacity": 60,
        "pullout": { "kind": "bond", "strength": 3 },
    }));
    let circle = json!({ "customSearchPlanes": [{ "cx": 2, "cy": 8, "radius": 68f64.sqrt() }] });
    let (_, forces) = f_and_forces(clay_slope(json!([bar]), circle), "Bishop");
    assert!((forces[0][2] - 48.0).abs() < 0.02, "{forces:?}");
}

#[test]
fn interface_friction_between_the_crossings_is_that_of_the_soil_in_the_mass() {
    // adhesion alone: r = 2·2.5 kPa, as a bond of 5 kN/m
    let r = json!({ "kind": "interface", "adhesion": 2.5, "frictionAngle": 0 });
    let d = clay_slope(json!([sheet(json!({ "pullout": r }))]), json!({}));
    carries(d, 5.0 * inside(), "adhesion");
    // friction: σ′v = 18·0.5 kPa up to the toe, then 18·(0.5 + x/2) under the face
    let tan = 10f64.to_radians().tan();
    let (a, b) = (crossing(-1.0), crossing(1.0));
    let force = 2.0 * tan * 18.0 * (0.5 * (b - a) + b * b / 4.0);
    let r = json!({ "kind": "interface", "adhesion": 0, "frictionAngle": 10, "scaleFactor": 1 });
    let bar = sheet(json!({ "pullout": r, "tensileCapacity": 500 }));
    carries(clay_slope(json!([bar]), json!({})), force, "friction");
}

/// A sheet at y = −0.5 with its head in the sliding mass (x = 2) and its far
/// end `behind` metres past the slip surface, on the crest side.
fn sheet_behind(behind: f64, pullout: Value) -> Value {
    sheet(json!({ "x1": 2, "x2": crossing(1.0) + behind, "pullout": pullout }))
}

fn interface(extra: Value) -> Value {
    with(
        &json!({ "kind": "interface", "adhesion": 0, "frictionAngle": 10 }),
        extra,
    )
}

/// The minimum embedment (FHWA-NHI-10-025, p. 9-14): an element that reaches
/// less than it behind the surface carries nothing there.
#[test]
fn a_short_embedment_behind_the_surface_carries_nothing() {
    let forces = |bar: Value| {
        let (f, forces) = f_and_forces(clay_slope(json!([bar]), json!({})), "Bishop");
        (f, forces.iter().map(|v| v[2]).collect::<Vec<f64>>())
    };
    let without = m_clay() / M_WEIGHT;
    let (f, none) = forces(sheet_behind(0.5, interface(json!({}))));
    assert!(none.is_empty(), "{none:?}");
    assert!((f / without - 1.0).abs() < 1e-4, "{f}");
    // 1.5 m counts, and so does 0.5 m without a minimum:
    // 2·α·tan δ·∫σ′v with α = 0.8 and σ′v = 18·(0.5 + x/2) under the face
    let pullout = |le: f64| {
        let c = crossing(1.0);
        2.0 * 0.8 * 10f64.to_radians().tan() * 18.0 * le * (0.5 + (c + le / 2.0) / 2.0)
    };
    let (f, one) = forces(sheet_behind(1.5, interface(json!({}))));
    assert_eq!(one.len(), 1);
    assert!((one[0] / pullout(1.5) - 1.0).abs() < 1e-3, "{one:?}");
    assert!(f > without);
    let (_, one) = forces(sheet_behind(0.5, interface(json!({ "minEmbedment": 0 }))));
    assert_eq!(one.len(), 1);
    assert!((one[0] / pullout(0.5) - 1.0).abs() < 1e-3, "{one:?}");
    // exactly the minimum counts; the other way round and an active element are the same
    assert_eq!(forces(sheet_behind(1.0, interface(json!({})))).1.len(), 1);
    for change in [
        json!({ "x1": crossing(1.0) + 0.5, "x2": 2 }),
        json!({ "application": "active" }),
    ] {
        let bar = with(&sheet_behind(0.5, interface(json!({}))), change);
        assert!(forces(bar).1.is_empty());
    }
    // the capacity of the short end does not count either
    let held = with(
        &sheet_behind(0.5, interface(json!({}))),
        json!({ "end2Capacity": 40 }),
    );
    assert!(forces(held).1.is_empty());
    // the other kinds of pullout have no minimum
    let bond = json!({ "kind": "bond", "strength": 5 });
    assert_eq!(forces(sheet_behind(0.5, bond)).1.len(), 1);
}

/// The length behind the surface counts no further than to where the element
/// enters the sliding mass again.
#[test]
fn an_embedment_is_measured_in_the_stable_ground() {
    let carried = |surface: Value, min: f64| {
        let r = json!({ "kind": "interface", "adhesion": 2.5, "frictionAngle": 0, "minEmbedment": min });
        let (_, f) = f_and_forces(
            clay_slope(
                json!([sheet(json!({ "y1": -1, "y2": -1, "pullout": r }))]),
                surface,
            ),
            "Janbu",
        );
        f.len()
    };
    // The surface of an_element_crossed_four_times_is_limited_on_each_side:
    // the crossing at 2.25 has 3.5 m of stable ground behind it, up to the
    // crossing at 5.75, the one at 8 + 6/7 has the rest of the element.
    let four = || {
        json!({
            "customSearchPlanes": [],
            "customSurfaces": [{ "points": [[-3, 0], [-1, -2], [1, -2], [3, -0.4], [5, -0.4], [7, -2], [8, -2], [14, 5]] }],
        })
    };
    assert_eq!(carried(four(), 0.0), 2);
    assert_eq!(carried(four(), 3.4), 2);
    assert_eq!(carried(four(), 3.6), 1);
    // Nor does a part in the air: at 45° from the mass through the circle at
    // y = 3, x = 2 + √80, the sheet leaves the ground (y = 5) after 2.83 m.
    let out = |min: f64| {
        let r = json!({ "kind": "interface", "adhesion": 2.5, "frictionAngle": 0, "minEmbedment": min });
        let x = 2.0 + 80f64.sqrt();
        let bar = sheet(json!({ "x1": x - 2.0, "y1": 1, "x2": x + 10.0, "y2": 13, "pullout": r }));
        f_and_forces(clay_slope(json!([bar]), json!({})), "Bishop")
            .1
            .len()
    };
    assert_eq!((out(0.0), out(2.7), out(2.95)), (1, 1, 0));
}

#[test]
fn an_active_element_crossed_twice_carries_its_force_at_both_crossings() {
    let bar = |q: f64| {
        sheet(
            json!({ "application": "active", "pullout": { "kind": "bond", "strength": q }, "end1Capacity": 500, "end2Capacity": 500 }),
        )
    };
    let (f, forces) = f_and_forces(clay_slope(json!([bar(5.0)]), json!({})), "Bishop");
    assert_eq!(forces.len(), 2);
    close(forces[0][1], -forces[1][1], 9);
    close(forces[0][2], 50.0, 9);
    close(forces[1][2], 50.0, 9);
    assert!((f / (m_clay() / M_WEIGHT) - 1.0).abs() < 1e-4, "{f}");
}

#[test]
fn an_element_crossed_four_times_is_limited_on_each_side() {
    // A surface that rises over the element between two dips. The mass moves
    // towards −x, so the crossings at x = −2 and 5.75 carry nothing; the one
    // at 2.25 has 4.25 m of the mass before it and 3.5 m of stable ground
    // behind it to the next free crossing, the one at 8 + 6/7 has 3 + 3/28 m
    // of the mass before it.
    let surface = json!({
        "customSearchPlanes": [],
        "customSurfaces": [{ "points": [[-3, 0], [-1, -2], [1, -2], [3, -0.4], [5, -0.4], [7, -2], [8, -2], [14, 5]] }],
    });
    let bar = sheet(
        json!({ "y1": -1, "y2": -1, "pullout": { "kind": "bond", "strength": 4 }, "end1Capacity": 40 }),
    );
    let (_, forces) = f_and_forces(clay_slope(json!([bar]), surface), "Janbu");
    assert_eq!(forces.len(), 2, "{forces:?}");
    close(forces[0][0], 2.25, 9);
    close(forces[0][2], 4.0 * 3.5, 9);
    close(forces[1][0], 8.0 + 6.0 / 7.0, 9);
    close(forces[1][2], 4.0 * (3.0 + 3.0 / 28.0), 9);
}

#[test]
fn an_element_pulled_at_both_crossings_keeps_its_force_at_both() {
    // The surface leaves the ground steeply at the toe (80.5°): an element at
    // 20° is pulled there and at the crest side, in tension all the way.
    let surface = json!({
        "customSearchPlanes": [],
        "customSurfaces": [{ "points": [[-2, 0], [-1.5, -3], [8, -2], [14, 5]] }],
    });
    let (dx, dy) = (20f64.to_radians().cos(), 20f64.to_radians().sin());
    let (px, py) = (-1.75, -1.5);
    let bar = sheet(json!({
        "x1": px - 4.0 * dx, "y1": py - 4.0 * dy, "x2": px + 18.0 * dx, "y2": py + 18.0 * dy,
        "tensileCapacity": 500, "pullout": { "kind": "bond", "strength": 5 },
    }));
    let (_, forces) = f_and_forces(clay_slope(json!([bar]), surface), "Janbu");
    assert_eq!(forces.len(), 2, "{forces:?}");
    // 4 m of bond in front of the first; behind the second what is left of 18 m
    close(forces[0][2], 20.0, 9);
    close(forces[1][2], 5.0 * (18.0 - (forces[1][0] - px) / dx), 9);
}

// ── Active anchors past the normal (issue #143) ───────────────────

/// An anchor crossing the rigid block's plane at its middle, `deg` past
/// the plane's normal on the pushed side (positive: the movement would
/// shorten it), 100 kN/m.
fn anchor_past_normal(deg: f64, extra: Value) -> Value {
    // Movement down the plane (rtl: towards −x) and the normal into the
    // stable ground.
    let l = 8.5f64.hypot(10.0);
    let (mx, my) = (-8.5 / l, -10.0 / l);
    let (nx, ny) = (10.0 / l, -8.5 / l);
    let d = deg.to_radians();
    let (ux, uy) = (d.cos() * nx + d.sin() * mx, d.cos() * ny + d.sin() * my);
    let (px, py) = (4.25, 5.0);
    with(
        &json!({ "x1": px - 3.0 * ux, "y1": py - 3.0 * uy, "x2": px + 10.0 * ux, "y2": py + 10.0 * uy, "tensileCapacity": 100 }),
        extra,
    )
}

#[test]
fn an_active_anchor_past_the_normal_gives_hoeks_plane_failure_solution() {
    // Hoek (Practical Rock Engineering), plane failure with a tensioned
    // anchor at θ from the normal, here δ past it on the pushed side:
    // F = (cL + (W cos ψ + T cos δ) tan φ) / (W sin ψ + T sin δ).
    let t = 100.0;
    for deg in [1.0, 3.0, 10.0, 30.0] {
        let d = f64::to_radians(deg);
        let exact =
            (cl() + (W * psi().cos() + t * d.cos()) * tan30()) / (W * psi().sin() + t * d.sin());
        for (m, o, digits) in methods() {
            for extra in [json!({}), json!({ "direction": "tangent" })] {
                let got = fos(block(json!([anchor_past_normal(deg, extra)])), m, o.clone());
                close(got, exact, digits);
            }
        }
    }
    // The passive anchor is dropped beyond 2° past the normal (unchanged).
    let plain = fos(block(json!([])), "Janbu", json!({}));
    close(
        fos(
            block(json!([anchor_past_normal(
                3.0,
                json!({ "application": "passive" })
            )])),
            "Janbu",
            json!({}),
        ),
        plain,
        9,
    );
}

/// The circles of the wall model: centre (34, cy), 0.3 m below the toe
/// (20, 0) of the wall, so that they enter the crest just behind the face
/// and cross the soil behind the wall steeply (thin wedges).
const WALL_CX: f64 = 34.0;

fn wall_radius(cy: f64) -> f64 {
    (WALL_CX - 20.0).hypot(cy) + 0.3
}

/// A straight element: a point on it and its unit direction into the
/// stable ground.
type Line = ([f64; 2], [f64; 2]);

/// A 10 m vertical wall (face at x = 20, sliding to +x), one circle, and
/// the element along `line` (450 kN/m, `application`) when given.
fn wall_model(cy: f64, element: Option<(Line, &str)>) -> Value {
    let reinforcements = match element {
        Some((([px, py], [ux, uy]), application)) => json!([{
            "x1": px - 6.0 * ux, "y1": py - 6.0 * uy, "x2": px + 10.0 * ux, "y2": py + 10.0 * uy,
            "tensileCapacity": 450, "application": application,
        }]),
        None => json!([]),
    };
    layered(
        &[[0.0, 10.0], [20.0, 10.0], [20.0, 0.0], [70.0, 0.0]],
        -20.0,
        &[("S", None, mc(10.0, 30.0, 19.0))],
        json!({
            "customSearchPlanes": [{ "cx": WALL_CX, "cy": cy, "radius": wall_radius(cy) }],
            "customPlanesOnly": true,
            "reinforcements": reinforcements,
        }),
    )
}

/// F (Janbu) on the wall's circle with the element (or none).
fn wall_fos(cy: f64, element: Option<(Line, &str)>) -> f64 {
    run_verification(wall_model(cy, element), "Janbu", json!({}))
        .0
        .unwrap()
}

/// The slice bases of the wall's circle, as the analysis makes them: each
/// one's start point and unit direction (+x, the direction of movement).
fn wall_bases(cy: f64) -> Vec<([f64; 2], [f64; 2], f64)> {
    let (_, slope) = run_verification(wall_model(cy, None), "Janbu", json!({}));
    let r = wall_radius(cy);
    let ints = slope
        .get_circle_external_intersection(WALL_CX, cy, r)
        .unwrap();
    get_slices(
        &slope,
        ints[0][0],
        ints[ints.len() - 1][0],
        WALL_CX,
        cy,
        r,
        None,
        &mut SliceScratch::new(),
    )
    .unwrap()
    .iter()
    .map(|q| {
        let (bx, by) = (q.x_right - q.x_left, q.y1_bottom - q.y0_bottom);
        let l = bx.hypot(by);
        ([q.x_left, q.y0_bottom], [bx / l, by / l], l)
    })
    .collect()
}

/// How far the element lies past the normal to the slice base it crosses
/// on the wall's circle, on the pushed side (degrees; negative on the
/// pulled side), and that base's index.
fn angle_past_normal(cy: f64, ([px, py], [ux, uy]): Line) -> (f64, usize) {
    for (i, ([x0, y0], [tx, ty], l)) in wall_bases(cy).into_iter().enumerate() {
        let den = tx * uy - ty * ux;
        let (qx, qy) = (px - x0, py - y0);
        let s = (qx * uy - qy * ux) / den;
        let w = (qx * ty - qy * tx) / den;
        if (0.0..=l).contains(&s) && (-6.0..=10.0).contains(&w) {
            return ((ux * tx + uy * ty).asin().to_degrees(), i);
        }
    }
    panic!("the element misses the circle");
}

#[test]
fn f_is_continuous_across_the_old_2_degree_threshold_for_an_active_anchor() {
    // Issue #143: an anchor through the steep part of a circle behind the
    // wall, 1.9° past the normal to the base it crosses (on the pushed
    // side), and a neighbouring circle (its centre 0.1–0.3 m lower) on which
    // it crosses the same base beyond 2°. Built from the slices the analysis
    // makes, so that the pair does not hang on the slice layout.
    let mut found = None;
    'search: for k in 0..40 {
        let c1 = 10.6 + 0.05 * k as f64;
        let bases = wall_bases(c1);
        // The steepest base above y = 1 and below y = 8.
        let Some((i, &([x0, y0], [tx, ty], l))) = bases
            .iter()
            .enumerate()
            .filter(|(_, b)| b.0[1] > 1.0 && b.0[1] < 8.0)
            .min_by(|a, b| a.1 .1[1].total_cmp(&b.1 .1[1]))
        else {
            continue;
        };
        let d = 1.9f64.to_radians();
        let (nx, ny) = (ty, -tx);
        let line: Line = (
            [x0 + 0.5 * l * tx, y0 + 0.5 * l * ty],
            [d.cos() * nx + d.sin() * tx, d.cos() * ny + d.sin() * ty],
        );
        let (a1, i1) = angle_past_normal(c1, line);
        assert_eq!(i1, i);
        close(a1, 1.9, 9);
        for j in 1..=6 {
            let c2 = c1 - 0.05 * j as f64;
            let (a2, i2) = angle_past_normal(c2, line);
            if i2 == i && a2 > 2.05 && a2 < 2.5 {
                found = Some((c1, c2, line));
                break 'search;
            }
        }
    }
    let (c1, c2, line) = found.expect("two neighbouring circles across 2° past the normal");
    let (a1, a2) = (
        wall_fos(c1, Some((line, "active"))),
        wall_fos(c2, Some((line, "active"))),
    );
    let (b1, b2) = (wall_fos(c1, None), wall_fos(c2, None));
    // The active anchor counts on both circles: F moves by no more than it
    // does without the anchor (plus 0.5 %), where before it fell to F
    // without it on the circle beyond 2°.
    assert!(
        (a1 - a2).abs() < (b1 - b2).abs() + 0.005 * a1,
        "active {a1} {a2}, bare {b1} {b2}"
    );
    assert!(a2 > 1.05 * b2, "active {a2} bare {b2}");
    // The passive anchor (unchanged): counted within 2°, not beyond.
    let (p1, p2) = (
        wall_fos(c1, Some((line, "passive"))),
        wall_fos(c2, Some((line, "passive"))),
    );
    close(p2, b2, 9);
    assert!(p1 > 1.01 * b1, "passive {p1} bare {b1}");
}

#[test]
fn passive_elements_go_to_the_passive_loads_divided_by_the_spacing() {
    let f = forces_for(with(&nail(), json!({ "application": "passive" })))[0].clone();
    assert!(f.passive);
    close(f.force, 150.0 / 1.5, 9);
}

#[test]
fn degenerate_elements_no_slices_a_pile_of_no_length_and_a_pile_beside_the_surface() {
    let mut s = slope_of();
    s.set_reinforcements(&[reinf(nail())]).unwrap();
    assert!(apply_reinforcement(&s, &mut [], 22.0, 18.0)
        .unwrap()
        .is_empty());
    s.set_reinforcements(&[]).unwrap();
    let piles: Vec<Pile> = serde_json::from_value(json!([
        { "x1": 20, "y1": 0, "x2": 20, "y2": 0, "force": 50 },
        { "x1": 38, "y1": 0, "x2": 38, "y2": -8, "force": 50 },
    ]))
    .unwrap();
    s.set_piles(&piles).unwrap();
    let slices = slices_on_circle(&mut s, 20.0);
    assert!(slices.iter().all(|q| q.reinforcement_forces.is_none()));
}

// ── pile.test.ts ──────────────────────────────────────────────────

const GROUND: [[f64; 2]; 4] = [[0.0, 10.0], [10.0, 10.0], [25.0, 0.0], [40.0, 0.0]];

#[test]
fn a_pile_raises_the_fos_and_resists_in_either_orientation() {
    let d = layered(
        &GROUND,
        -10.0,
        &[("S", None, mc(10.0, 20.0, 20.0))],
        json!({ "customSearchPlanes": [{ "cx": 22, "cy": 22, "radius": 22 }], "customPlanesOnly": true }),
    );
    let plain = fos(d.clone(), "Bishop", json!({}));
    let piled = fos(
        with(
            &d,
            json!({ "piles": [{ "x1": 15, "y1": 10, "x2": 15, "y2": -10, "force": 50 }] }),
        ),
        "Bishop",
        json!({}),
    );
    assert!(piled > plain * 1.05);
    // The mirror image gives the same.
    let m = |x: f64| 40.0 - x;
    let mut coords: Vec<Value> = d["coordinates"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| json!([m(p[0].as_f64().unwrap()), p[1]]))
        .collect();
    coords.reverse();
    let mirrored = with(
        &d,
        json!({
            "coordinates": coords,
            "regionAssignments": d["regionAssignments"].as_array().unwrap().iter()
                .map(|r| with(r, json!({ "point": [m(r["point"][0].as_f64().unwrap()), r["point"][1]] })))
                .collect::<Vec<_>>(),
            "customSearchPlanes": [{ "cx": m(22.0), "cy": 22, "radius": 22 }],
            "piles": [{ "x1": m(15.0), "y1": 10, "x2": m(15.0), "y2": -10, "force": 50 }],
        }),
    );
    close(fos(mirrored, "Bishop", json!({})), piled, 6);
}

#[test]
fn undrained_lime_cement_columns_give_the_fos_of_an_undrained_clay_of_that_strength() {
    let kc = json!({
        "kind": "lime-cement-columns", "unitWeight": 16, "soilSu": 10, "suRefDepth": 0, "suRateOfChange": 0,
        "columnSu": 120, "areaRatio": 0.25,
    });
    let geom = [[0.0, 0.0], [10.0, 0.0], [16.0, -4.0], [26.0, -4.0]];
    let surface = json!({ "customSearchPlanes": [{ "cx": 13, "cy": 6, "radius": 11 }], "customPlanesOnly": true });
    let a = fos(
        layered(&geom, -12.0, &[("KC", None, kc)], surface.clone()),
        "Bishop",
        json!({}),
    );
    let b = fos(
        layered(
            &geom,
            -12.0,
            &[("Su", None, su(0.25 * 120.0 + 0.75 * 10.0, 16.0))],
            surface,
        ),
        "Bishop",
        json!({}),
    );
    close(a, b, 6);
}
