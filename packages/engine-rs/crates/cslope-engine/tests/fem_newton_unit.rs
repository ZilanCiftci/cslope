//! `newton_at_f` (fem/newton.rs) against the same method written out plainly:
//! the tangent formed at the start of every iteration, at the displacements
//! the iteration before ended with. The engine takes the tangent over from
//! the line search when the full step was taken, and must form it again after
//! a shorter one. Bit for bit, in the displacements and the iterations.

use cslope_engine::fem::model::{build_fe_model, FeMaterialParameters, FeModel, FeModelOptions};
use cslope_engine::fem::newton::{
    evaluate, newton_at_f, norm2, GaussStrength, NewtonOptions, NewtonState,
};
use cslope_engine::fem::sparse::SparseCholesky;
use cslope_engine::fem::srm::{empty_state, reduce};
use cslope_engine::model::build_slope::build_slope;
use cslope_engine::model::canonical::to_canonical_slope_definition;
use cslope_engine::types::{FlowRule, SlopeDefinition};
use serde_json::json;
use std::collections::BTreeMap;

/// A slope of one soil without dilation, coarse.
fn model() -> FeModel {
    let def: SlopeDefinition = serde_json::from_value(json!({
        "coordinates": [[0, 0], [0, 10], [10, 10], [20, 5], [40, 5], [40, 0]],
        "materials": [{ "name": "Soil", "model": { "kind": "mohr-coulomb", "unitWeight": 20, "cohesion": 8, "frictionAngle": 25 } }],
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

/// ‖f − fint(u)‖ from the unstressed state, with the out-of-balance forces
/// in `r` and the tangent at u in `k`.
fn residual(
    m: &FeModel,
    s: &GaussStrength,
    u: &[f64],
    r: &mut [f64],
    k: Option<&mut SparseCholesky>,
) -> f64 {
    let n = 12 * m.element_count;
    let (mut fint, mut stress, mut ep) = (vec![0.0; m.eq_count], vec![0.0; n], vec![0.0; n]);
    evaluate(
        m,
        m.element_equations(),
        u,
        &vec![0.0; n],
        s,
        false,
        &mut fint,
        &mut stress,
        &mut ep,
        k,
    )
    .unwrap();
    for (r, (f, fint)) in r.iter_mut().zip(m.f.iter().zip(&fint)) {
        *r = f - fint;
    }
    norm2(r)
}

/// The displacements, the iterations and how many of them, but for the last,
/// took a shorter step than the full one.
fn plain_newton(m: &FeModel, s: &GaussStrength, unsymmetric: bool) -> (Vec<f64>, usize, usize) {
    let mut u = vec![0.0; m.eq_count];
    let mut r = vec![0.0; m.eq_count];
    let mut k = m.k.empty_copy(unsymmetric);
    let (mut shorter, mut last_was_shorter) = (0, false);
    for iteration in 0..100 {
        let rn = residual(m, s, &u, &mut r, Some(&mut k));
        if rn <= 1e-6 * m.load_norm {
            return (u, iteration, shorter);
        }
        shorter += usize::from(last_was_shorter);
        let tangent = k.factor().is_ok();
        let mut du = r.clone();
        if tangent {
            k.solve(&mut du);
        } else {
            m.k.solve(&mut du);
        }
        // the first of twenty halved steps with the sufficient decrease, else
        // the one with the lowest residual
        let mut best = (rn, 0.0);
        let mut alpha = 1.0;
        for _ in 0..20 {
            let at: Vec<f64> = u.iter().zip(&du).map(|(u, d)| u + alpha * d).collect();
            let rt = residual(m, s, &at, &mut r, None);
            if rt < best.0 {
                best = (rt, alpha);
            }
            let slope: f64 = if tangent { 1.0 - 2e-4 * alpha } else { 1.0 };
            if rt <= slope.sqrt() * rn {
                break;
            }
            alpha /= 2.0;
        }
        assert!(best.1 > 0.0, "no step lowers the residual");
        for (u, d) in u.iter_mut().zip(&du) {
            *u += best.1 * d;
        }
        last_was_shorter = best.1 < 1.0;
    }
    panic!("no convergence");
}

#[test]
fn the_tangent_is_formed_again_after_a_shortened_step() {
    let m = model();
    for rule in [FlowRule::DavisB, FlowRule::NonAssociated] {
        let mut shorter = 0;
        for f in [1.1, 1.2] {
            let s = reduce(&m, f, rule, 1.0).strength;
            let (u, iterations, n) = plain_newton(&m, &s, rule == FlowRule::NonAssociated);
            shorter += n;
            let mut state = empty_state(&m);
            let mut newton = NewtonState {
                u: &mut state.u,
                ep: &mut state.evp,
                stress: &mut state.stress,
                bar_ep: &mut state.bar_ep,
                f,
            };
            let r = newton_at_f(
                &m,
                m.element_equations(),
                &s,
                &mut newton,
                &NewtonOptions::default(),
            )
            .unwrap();
            assert!(r.converged);
            assert_eq!(r.iterations, iterations, "{rule:?}, F = {f}");
            assert!(state.u == u, "{rule:?}, F = {f}: displacements");
        }
        assert!(shorter > 0, "{rule:?}: every step was the full one");
    }
}

#[test]
fn an_iteration_accepted_at_rest_returns_the_state_it_rests_at() {
    // Tolerances around the rounding level: the iteration comes to rest
    // above some of them, within ten times (REST_FACTOR).
    let m = model();
    let n = 12 * m.element_count;
    let mut at_rest = 0;
    for f in [1.0, 1.1, 1.2] {
        let s = reduce(&m, f, FlowRule::DavisB, 1.0).strength;
        let mut tolerance = 2e-12;
        for _ in 0..12 {
            tolerance /= 2.0;
            let mut state = empty_state(&m);
            let mut newton = NewtonState {
                u: &mut state.u,
                ep: &mut state.evp,
                stress: &mut state.stress,
                bar_ep: &mut state.bar_ep,
                f,
            };
            let options = NewtonOptions {
                tolerance: Some(tolerance),
                ..Default::default()
            };
            let r = newton_at_f(&m, m.element_equations(), &s, &mut newton, &options).unwrap();
            if !r.converged {
                continue;
            }
            let (mut fint, mut stress, mut ep) =
                (vec![0.0; m.eq_count], vec![0.0; n], vec![0.0; n]);
            evaluate(
                &m,
                m.element_equations(),
                &state.u,
                &vec![0.0; n],
                &s,
                false,
                &mut fint,
                &mut stress,
                &mut ep,
                None,
            )
            .unwrap();
            let out: Vec<f64> = m.f.iter().zip(&fint).map(|(f, i)| f - i).collect();
            let rest = norm2(&out) / (tolerance * m.load_norm);
            assert!(rest <= 10.0, "F = {f}, {tolerance:e}: {rest}");
            assert!(state.stress == stress, "F = {f}, {tolerance:e}: stresses");
            assert!(state.evp == ep, "F = {f}, {tolerance:e}: plastic strains");
            at_rest += usize::from(rest > 1.0);
        }
    }
    assert!(at_rest > 0, "no iteration was accepted at rest");
}
