//! `solve_at_f` (fem/srm.rs) against the viscoplastic iteration written out
//! plainly: the engine prepares the numbers that are the same in every
//! iteration once, and leaves an elastic point after the yield test. Bit for
//! bit, in the whole state.

use cslope_engine::fem::elements::GP_STRIDE;
use cslope_engine::fem::model::{build_fe_model, FeMaterialParameters, FeModel, FeModelOptions};
use cslope_engine::fem::srm::{empty_state, reduce, solve_at_f, SrmOptions, SrmState};
use cslope_engine::model::build_slope::build_slope;
use cslope_engine::model::canonical::to_canonical_slope_definition;
use cslope_engine::types::{FlowRule, SlopeDefinition};
use serde_json::json;
use std::collections::BTreeMap;

/// A slope of one soil without dilation, coarse.
fn model(cohesion: f64) -> FeModel {
    let def: SlopeDefinition = serde_json::from_value(json!({
        "coordinates": [[0, 0], [0, 10], [10, 10], [20, 5], [40, 5], [40, 0]],
        "materials": [{ "name": "Soil", "model": { "kind": "mohr-coulomb", "unitWeight": 20, "cohesion": cohesion, "frictionAngle": 25 } }],
    }))
    .unwrap();
    let slope = build_slope(&to_canonical_slope_definition(&def, None).unwrap()).unwrap();
    let soil = FeMaterialParameters {
        dilation_angle: Some(0.0),
        ..Default::default()
    };
    let options = FeModelOptions {
        element_size: Some(2.0),
        material_parameters: Some(BTreeMap::from([("Soil".to_string(), soil)])),
        ..Default::default()
    };
    build_fe_model(&slope, &options).unwrap()
}

/// How many points were elastic, on Mohr–Coulomb, on the undrained cap, on
/// the tension cut-off and beyond the apex.
type Count = [usize; 5];

/// `iterations` viscoplastic iterations at F from the unloaded state, without
/// reinforcement, piles, initial stresses or acceleration.
fn plain(
    m: &FeModel,
    f_red: f64,
    rule: FlowRule,
    cutoff: bool,
    iterations: usize,
    count: &mut Count,
) -> SrmState {
    let red = reduce(m, f_red, rule, 1.0);
    let st = &red.strength;
    let eqs = m.element_equations();
    let mut state = empty_state(m);
    for _ in 0..iterations {
        let mut u: Vec<f64> =
            m.f.iter()
                .zip(&state.body_loads)
                .map(|(f, b)| f + b)
                .collect();
        m.k.solve(&mut u);
        for e in 0..m.element_count {
            let (young, nu) = (m.el_e[e], m.el_nu[e]);
            let lam = (young * nu) / ((1.0 + nu) * (1.0 - 2.0 * nu));
            let mu = young / (2.0 * (1.0 + nu));
            let eq = &eqs[12 * e..12 * e + 12];
            let at = |k: usize| if eq[k] >= 0 { u[eq[k] as usize] } else { 0.0 };
            let mut load = [0.0; 12];
            for i in 3 * e..3 * e + 3 {
                let gp = &m.gp[i * GP_STRIDE..(i + 1) * GP_STRIDE];
                let evp = &mut state.evp[4 * i..4 * i + 4];
                let (mut ex, mut ey, mut gxy) = (0.0, 0.0, 0.0);
                for k in 0..6 {
                    ex += gp[k] * at(2 * k);
                    ey += gp[6 + k] * at(2 * k + 1);
                    gxy += gp[6 + k] * at(2 * k) + gp[k] * at(2 * k + 1);
                }
                ex -= evp[0];
                ey -= evp[1];
                gxy -= evp[2];
                let ez = -evp[3];
                let tr = ex + ey + ez;
                let sx = lam * tr + 2.0 * mu * ex;
                let sy = lam * tr + 2.0 * mu * ey;
                let txy = mu * gxy;
                let sz = lam * tr + 2.0 * mu * ez;
                state.stress[4 * i..4 * i + 4].copy_from_slice(&[sx, sy, txy, sz]);
                let pm = (sx + sy) / 2.0;
                let hd = (sx - sy) / 2.0;
                let rad = (hd * hd + txy * txy).sqrt();
                let (s_a, s_b) = (pm + rad, pm - rad);
                let c2 = if rad > 0.0 { hd / rad } else { 1.0 };
                let s2 = if rad > 0.0 { txy / rad } else { 0.0 };
                let (z1, z3) = (sz > s_a, sz < s_b);
                let s1 = if z1 { sz } else { s_a };
                let s3 = if z3 { sz } else { s_b };
                let (sp, ssi) = (st.sin_phi[i], st.sin_psi.as_ref().unwrap()[i]);
                let f = (s1 - s3) / 2.0 + ((s1 + s3) / 2.0) * sp - st.c[i] * st.cos_phi[i];
                let f_u = (s1 - s3) / 2.0 - st.cu[i];
                let (mut r1, mut r3) = (0.0, 0.0);
                let mut kind = 0;
                if f_u > 0.0 && f_u * red.dt_u[i] > f * red.dt[i] {
                    let k = f_u * red.dt_u[i];
                    (r1, r3) = (k / 2.0, -k / 2.0);
                    kind = 2;
                } else if f > 0.0 {
                    let k = f * red.dt[i];
                    (r1, r3) = ((k * (1.0 + ssi)) / 2.0, (k * (-1.0 + ssi)) / 2.0);
                    kind = 1;
                }
                if cutoff && s1 > 0.0 {
                    r1 += s1 * red.dt_t[i];
                    kind = 3;
                } else if sp > 0.0 && f > 0.0 {
                    let apex = (st.c[i] * st.cos_phi[i]) / sp;
                    if s1 > apex {
                        r1 += (s1 - apex) * red.dt_t[i];
                        kind = 4;
                    }
                }
                count[kind] += 1;
                if r1 == 0.0 && r3 == 0.0 {
                    continue;
                }
                let e_a = if z1 { 0.0 } else { r1 };
                let e_b = if z3 { 0.0 } else { r3 };
                let e_z = (if z1 { r1 } else { 0.0 }) + (if z3 { r3 } else { 0.0 });
                let dex = (e_a * (1.0 + c2) + e_b * (1.0 - c2)) / 2.0;
                let dey = (e_a * (1.0 - c2) + e_b * (1.0 + c2)) / 2.0;
                let dg = (e_a - e_b) * s2;
                for (e, d) in evp.iter_mut().zip([dex, dey, dg, e_z]) {
                    *e += d;
                }
                let dtr = dex + dey + e_z;
                let dsx = lam * dtr + 2.0 * mu * dex;
                let dsy = lam * dtr + 2.0 * mu * dey;
                let dtxy = mu * dg;
                for k in 0..6 {
                    load[2 * k] += (gp[k] * dsx + gp[6 + k] * dtxy) * gp[12];
                    load[2 * k + 1] += (gp[6 + k] * dsy + gp[k] * dtxy) * gp[12];
                }
            }
            for (k, load) in load.iter().enumerate() {
                if eq[k] >= 0 {
                    state.body_loads[eq[k] as usize] += load;
                }
            }
        }
        state.u = u;
    }
    state
}

fn bits(v: &[f64]) -> Vec<u64> {
    v.iter().map(|v| v.to_bits()).collect()
}

#[test]
fn the_viscoplastic_iteration_gives_the_bits_of_the_plain_one() {
    let mut count = [0; 5];
    for cohesion in [0.0, 8.0] {
        let mut m = model(cohesion);
        for cap in [f64::INFINITY, 15.0] {
            // (the undrained cap of a combined material, at every other point)
            for cu in m.gp_cu.iter_mut().step_by(2) {
                *cu = cap;
            }
            for rule in [FlowRule::DavisB, FlowRule::NonAssociated] {
                for cutoff in [false, true] {
                    // at once at F = 1.3: beyond the limit load
                    let iterations = 40;
                    let mut state = empty_state(&m);
                    let options = SrmOptions {
                        flow_rule: Some(rule),
                        tension_cutoff: Some(cutoff),
                        max_iterations: Some(iterations),
                        tolerance: Some(1e-14),
                        ..Default::default()
                    };
                    let r = solve_at_f(&m, 1.3, &mut state, &options, m.element_equations());
                    assert_eq!(r.unwrap().iterations, iterations);
                    let p = plain(&m, 1.3, rule, cutoff, iterations, &mut count);
                    let name = format!("c {cohesion}, cu {cap}, {rule:?}, cut-off {cutoff}");
                    assert!(bits(&state.stress) == bits(&p.stress), "{name}: stresses");
                    assert!(bits(&state.evp) == bits(&p.evp), "{name}: strains");
                    assert!(
                        bits(&state.body_loads) == bits(&p.body_loads),
                        "{name}: loads"
                    );
                    assert!(bits(&state.u) == bits(&p.u), "{name}: displacements");
                }
            }
        }
    }
    // every kind of point was there
    assert!(count.iter().all(|&n| n > 100), "{count:?}");
}
