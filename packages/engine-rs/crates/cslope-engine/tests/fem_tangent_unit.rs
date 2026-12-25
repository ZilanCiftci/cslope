//! The tangent stiffness that `evaluate` (fem/newton.rs) assembles against
//! one formed here element by element from the model's data, bit for bit:
//! symmetric and unsymmetric, with elastic and plastic points.
#![allow(clippy::needless_range_loop)]

use cslope_engine::fem::elements::GP_STRIDE;
use cslope_engine::fem::model::{
    build_fe_model, solve_elastic, FeMaterialParameters, FeModel, FeModelOptions,
};
use cslope_engine::fem::newton::{evaluate, return_map_into, GaussStrength};
use cslope_engine::fem::sparse::SparseCholesky;
use cslope_engine::fem::srm::reduce;
use cslope_engine::model::build_slope::build_slope;
use cslope_engine::model::canonical::to_canonical_slope_definition;
use cslope_engine::model::slope::Slope;
use cslope_engine::types::{FlowRule, SlopeDefinition};
use serde_json::json;
use std::collections::BTreeMap;

/// An embankment of two layers on a foundation, coarse.
fn slope() -> Slope {
    let material = |name: &str, c: f64| json!({ "name": name, "model": { "kind": "mohr-coulomb", "unitWeight": 20, "cohesion": c, "frictionAngle": 25 } });
    let def: SlopeDefinition = serde_json::from_value(json!({
        "coordinates": [[0, 0], [0, 10], [10, 10], [20, 5], [40, 5], [40, 0]],
        "materials": [material("found", 15.0), material("fill1", 8.0), material("fill2", 8.0)],
        "materialBoundaries": [{ "coordinates": [[0, 5], [40, 5]], "materialName": "found" }, { "coordinates": [[0, 7.5], [40, 7.5]], "materialName": "fill1" }],
        "regionAssignments": [{ "point": [20, 2.5], "materialName": "found" }, { "point": [5, 6], "materialName": "fill1" }, { "point": [5, 9], "materialName": "fill2" }],
    }))
    .unwrap();
    build_slope(&to_canonical_slope_definition(&def, None).unwrap()).unwrap()
}

/// Mesh options with the elastic parameters of `material`.
fn options(material: &str, young: f64, nu: f64) -> FeModelOptions {
    let p = FeMaterialParameters {
        youngs_modulus: Some(young),
        poissons_ratio: Some(nu),
        dilation_angle: Some(0.0),
        ..Default::default()
    };
    FeModelOptions {
        element_size: Some(2.5),
        material_parameters: Some(BTreeMap::from([(material.to_string(), p)])),
        ..Default::default()
    }
}

/// The tangent by `evaluate` from the displacements u without plastic strain.
fn assembled(m: &FeModel, u: &[f64], s: &GaussStrength, unsymmetric: bool) -> SparseCholesky {
    let n = 12 * m.element_count;
    let mut k = m.k.empty_copy(unsymmetric);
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
        Some(&mut k),
    )
    .unwrap();
    k
}

/// The same from Σ Bᵀ C B w of the three points of each element, with the
/// number of elements whose points are all elastic.
fn reference(
    m: &FeModel,
    u: &[f64],
    s: &GaussStrength,
    unsymmetric: bool,
) -> (SparseCholesky, usize) {
    let eqs = m.element_equations();
    let mut k = m.k.empty_copy(unsymmetric);
    let mut elastic_elements = 0;
    for e in 0..m.element_count {
        let eq = &eqs[12 * e..12 * e + 12];
        let ue: Vec<f64> = eq
            .iter()
            .map(|&q| if q >= 0 { u[q as usize] } else { 0.0 })
            .collect();
        let (young, nu) = (m.el_e[e], m.el_nu[e]);
        let lam = (young * nu) / ((1.0 + nu) * (1.0 - 2.0 * nu));
        let mu = young / (2.0 * (1.0 + nu));
        let mut ke = [[0.0f64; 12]; 12];
        let mut plastic = false;
        for g in 0..3 {
            let i = 3 * e + g;
            let gp = &m.gp[i * GP_STRIDE..(i + 1) * GP_STRIDE];
            let (mut ex, mut ey, mut gxy) = (0.0, 0.0, 0.0);
            for a in 0..6 {
                ex += gp[a] * ue[2 * a];
                ey += gp[6 + a] * ue[2 * a + 1];
                gxy += gp[6 + a] * ue[2 * a] + gp[a] * ue[2 * a + 1];
            }
            let tr = ex + ey;
            let mut c = [0.0f64; 16];
            plastic |= return_map_into(
                lam * tr + 2.0 * mu * ex,
                lam * tr + 2.0 * mu * ey,
                mu * gxy,
                lam * tr,
                young,
                nu,
                s.c[i],
                s.sin_phi[i],
                s.cos_phi[i],
                false,
                s.cu[i],
                &mut [0.0; 4],
                Some(&mut c),
                s.sin_psi.as_ref().map_or(s.sin_phi[i], |p| p[i]),
            )
            .unwrap();
            // the in-plane part: rows and columns εx, εy, γxy
            let mut d = [[c[0], c[1], c[2]], [c[4], c[5], c[6]], [c[8], c[9], c[10]]];
            if !unsymmetric {
                for (p, q) in [(0, 1), (0, 2), (1, 2)] {
                    let v = (d[p][q] + d[q][p]) / 2.0;
                    d[p][q] = v;
                    d[q][p] = v;
                }
            }
            for a in 0..6 {
                let (ax, ay) = (gp[a], gp[6 + a]);
                let row = |p: usize, q: usize| [ax, ay][p] * d[p][q] + [ay, ax][p] * d[2][q];
                for b in 0..6 {
                    let (bx, by) = (gp[b], gp[6 + b]);
                    for p in 0..2 {
                        ke[2 * a + p][2 * b] += gp[12] * (row(p, 0) * bx + row(p, 2) * by);
                        ke[2 * a + p][2 * b + 1] += gp[12] * (row(p, 1) * by + row(p, 2) * bx);
                    }
                }
            }
        }
        elastic_elements += usize::from(!plastic);
        for a in 0..12 {
            for b in 0..12 {
                // (a symmetric matrix from the lower triangle of ke)
                if eq[a] < 0 || eq[b] < 0 || (!unsymmetric && b > a) {
                    continue;
                }
                let at = k.index_of(eq[a] as usize, eq[b] as usize).unwrap();
                match k.upper.as_mut() {
                    Some(upper) if eq[a] < eq[b] => upper[at] += ke[a][b],
                    _ => k.values[at] += ke[a][b],
                }
            }
        }
    }
    (k, elastic_elements)
}

fn bits(v: &[f64]) -> Vec<u64> {
    v.iter().map(|v| v.to_bits()).collect()
}

/// Asserts that the tangent of `m` has the bits of the reference; returns the
/// share of its elements that are elastic.
#[track_caller]
fn check(m: &FeModel, u: &[f64], s: &GaussStrength, unsymmetric: bool) -> f64 {
    let k = assembled(m, u, s, unsymmetric);
    let (r, elastic) = reference(m, u, s, unsymmetric);
    assert!(bits(&k.values) == bits(&r.values), "lower triangle");
    if unsymmetric {
        assert!(
            bits(k.upper.as_ref().unwrap()) == bits(r.upper.as_ref().unwrap()),
            "upper triangle"
        );
    }
    elastic as f64 / m.element_count as f64
}

#[test]
fn the_tangent_is_the_sum_over_the_elements() {
    let m = build_fe_model(&slope(), &options("found", 30000.0, 0.35)).unwrap();
    let u = solve_elastic(&m).u;
    for (rule, unsymmetric) in [
        (FlowRule::DavisB, false),
        (FlowRule::Associated, false),
        (FlowRule::NonAssociated, true),
    ] {
        let elastic = check(&m, &u, &reduce(&m, 1.0, rule, 1.0).strength, unsymmetric);
        assert!(elastic > 0.1 && elastic < 1.0, "{rule:?}: {elastic}");
    }
}
