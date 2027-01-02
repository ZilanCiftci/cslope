//! The passes over the slices of the factor of safety iterations
//! (solvers.rs) for the common surface: no passive reinforcement and no
//! combined-strength slice (`SliceArrays::simple`). The arithmetic is that
//! of `solve_slice_normal` and of the general passes, operation by
//! operation, so every factor is the same bit for bit; only independent
//! work runs side by side:
//!
//! - at λ = 0 the interslice shear is zero, so no slice waits for the one
//!   before it (`uncoupled`): the normal forces are one loop without a
//!   dependency from slice to slice;
//! - at λ ≠ 0 the moment and the force iteration at one λ do not read each
//!   other, so their passes share a loop (`coupled2`).
//!
//! The formulas are thus written twice, here and in the general passes, and
//! a change to one is a change to both: the tests below run both on the same
//! surfaces and require the same bits.

use crate::model::solvers::{FosIteration, SliceArrays, SolverResult};

/// max(|d|, 1e-12) with the sign of d, as `solve_slice_normal` guards its
/// denominators.
#[inline(always)]
fn guarded(d: f64) -> f64 {
    let floor = if d >= 0.0 { 1e-12 } else { -1e-12 };
    if d.abs() < 1e-12 {
        floor
    } else {
        d
    }
}

/// (resisting, pushing) of moment (M) or force equilibrium at λ = 0; the
/// base normal forces go to `normals`.
pub(crate) fn uncoupled<const M: bool>(p: &mut SliceArrays, fos: f64) -> (f64, f64) {
    let n = p.w0.len();
    {
        let (w0, es, st, cos) = (
            &p.w0[..n],
            &p.c_eff_sin[..n],
            &p.sin_tan[..n],
            &p.cos_as[..n],
        );
        let normals = &mut p.normals[..n];
        for i in 0..n {
            normals[i] = (w0[i] - es[i] / fos) / guarded(cos[i] + st[i] / fos);
        }
    }
    sums::<M>(p)
}

/// The resisting and pushing sums over the normal forces in `normals`.
#[inline(always)]
fn sums<const M: bool>(p: &SliceArrays) -> (f64, f64) {
    let n = p.w0.len();
    let nn = &p.normals[..n];
    let (c_bl, u_bl, tan) = (&p.c_bl[..n], &p.u_bl[..n], &p.tan_phis[..n]);
    let (mut res, mut push) = (0.0, 0.0);
    if M {
        let (r, a, d) = (&p.shear_arms[..n], &p.normal_arms[..n], &p.driving[..n]);
        for i in 0..n {
            res += (c_bl[i] + (nn[i] - u_bl[i]) * tan[i]) * r[i];
            push += d[i] + nn[i] * a[i];
        }
    } else {
        let (cos, sin, h) = (&p.cos_as[..n], &p.sin_as[..n], &p.h0[..n]);
        for i in 0..n {
            res += (c_bl[i] + (nn[i] - u_bl[i]) * tan[i]) * cos[i];
            push += nn[i] * sin[i] + h[i];
        }
    }
    (res, push)
}

/// (resisting, pushing) of moment (M) or force equilibrium at λ.
pub(crate) fn coupled<const M: bool>(p: &mut SliceArrays, lambda: f64, fos: f64) -> (f64, f64) {
    let n = p.w0.len();
    {
        let (w0, h0, ec, es, st, tc) = (
            &p.w0[..n],
            &p.h0[..n],
            &p.c_eff_cos[..n],
            &p.c_eff_sin[..n],
            &p.sin_tan[..n],
            &p.tan_cos[..n],
        );
        let (cos, sin, funcs) = (&p.cos_as[..n], &p.sin_as[..n], &p.funcs[..n]);
        let normals = &mut p.normals[..n];
        let (mut e, mut x) = (0.0, 0.0);
        for i in 0..n {
            let sf = lambda * funcs[i];
            let base = (e - h0[i]) + ec[i] / fos;
            let k = tc[i] / fos - sin[i];
            let num = w0[i] + x - es[i] / fos + base * sf;
            let nn = num / guarded(guarded(cos[i] + st[i] / fos) - k * sf);
            e = base + nn * k;
            x = -e * sf;
            normals[i] = nn;
        }
    }
    sums::<M>(p)
}

/// `coupled::<true>` at `fos[0]` and `coupled::<false>` at `fos[1]` in one
/// loop (the normal forces are not kept).
pub(crate) fn coupled2(p: &SliceArrays, lambda: f64, fos: [f64; 2]) -> [(f64, f64); 2] {
    let n = p.w0.len();
    let (w0, h0, ec, es, st, tc) = (
        &p.w0[..n],
        &p.h0[..n],
        &p.c_eff_cos[..n],
        &p.c_eff_sin[..n],
        &p.sin_tan[..n],
        &p.tan_cos[..n],
    );
    let (cos, sin, funcs) = (&p.cos_as[..n], &p.sin_as[..n], &p.funcs[..n]);
    let (c_bl, u_bl, tan) = (&p.c_bl[..n], &p.u_bl[..n], &p.tan_phis[..n]);
    let (r, a, d) = (&p.shear_arms[..n], &p.normal_arms[..n], &p.driving[..n]);
    let (mut e, mut x) = ([0.0f64; 2], [0.0f64; 2]);
    let (mut res, mut push) = ([0.0f64; 2], [0.0f64; 2]);
    for i in 0..n {
        let sf = lambda * funcs[i];
        let mut nn = [0.0f64; 2];
        for l in 0..2 {
            let base = (e[l] - h0[i]) + ec[i] / fos[l];
            let k = tc[i] / fos[l] - sin[i];
            let num = w0[i] + x[l] - es[i] / fos[l] + base * sf;
            nn[l] = num / guarded(guarded(cos[i] + st[i] / fos[l]) - k * sf);
            e[l] = base + nn[l] * k;
            x[l] = -e[l] * sf;
        }
        let arm = [r[i], cos[i]];
        let lever = [a[i], sin[i]];
        let fixed = [d[i], h0[i]];
        for l in 0..2 {
            res[l] += (c_bl[i] + (nn[l] - u_bl[i]) * tan[i]) * arm[l];
            push[l] += fixed[l] + nn[l] * lever[l];
        }
    }
    [(res[0], push[0]), (res[1], push[1])]
}

/// One iteration to its end.
pub(crate) fn solve<const M: bool>(
    p: &mut SliceArrays,
    lambda: f64,
    mut it: FosIteration,
) -> SolverResult {
    while it.running() {
        let f = it.trial();
        let (r, d) = if lambda == 0.0 {
            uncoupled::<M>(p, f)
        } else {
            coupled::<M>(p, lambda, f)
        };
        it.step(r, d);
    }
    it.result()
}

/// The moment and the force iteration at one λ, each as `solve` runs it.
/// Without a moment solution its result stands for both
/// (`solvers::solve_fos_both`).
pub(crate) fn solve_both(
    p: &mut SliceArrays,
    lambda: f64,
    mut moment: FosIteration,
    mut force: FosIteration,
) -> (SolverResult, SolverResult) {
    if lambda != 0.0 {
        while moment.running() && force.running() {
            let [m, f] = coupled2(p, lambda, [moment.trial(), force.trial()]);
            moment.step(m.0, m.1);
            force.step(f.0, f.1);
        }
    }
    let m = solve::<true>(p, lambda, moment);
    if m.fos.is_none() {
        return (m, m);
    }
    (m, solve::<false>(p, lambda, force))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::model::solvers::{
        analyse_morgenstern_price, evaluate_plane, solve_fos_both,
        solve_fos_generic_force_circular, solve_fos_generic_moment, EvalScratch, MpSolver,
    };
    use crate::model::test_models::{analysed_model, verification_model};
    use crate::types::geometry::Slice;
    use serde_json::{json, Value};
    use std::cell::Cell;

    thread_local! {
        /// Makes `SliceArrays::fill` call no surface simple, so that every
        /// solve of the thread takes the general passes.
        pub(crate) static GENERAL_ONLY: Cell<bool> = const { Cell::new(false) };
    }

    fn general<T>(f: impl FnOnce() -> T) -> T {
        GENERAL_ONLY.set(true);
        let r = f();
        GENERAL_ONLY.set(false);
        r
    }

    /// (problem, added to the definition, options): dry, water, loads, line
    /// loads, seismic, water-filled and automatic cracks, active
    /// reinforcement and piles, drawdown, a stress-dependent strength,
    /// non-circular and composite surfaces.
    fn models() -> Vec<(&'static str, Value, Value)> {
        let none = || json!({});
        let udls = json!({"udls": [{"magnitude": 20, "x1": 0, "x2": 1000}]});
        vec![
            ("V001", none(), none()),
            ("V003", none(), none()),
            ("V006", none(), none()),
            ("V009a", none(), none()),
            ("V013b", none(), none()),
            ("V017a", none(), none()),
            ("V021d", none(), none()),
            ("V033", none(), none()),
            ("V037", none(), none()),
            ("V048", none(), none()),
            (
                "V050b",
                none(),
                json!({"seismicHorizontal": 0.15, "seismicVertical": 0.05}),
            ),
            ("V051", none(), none()),
            ("V066d", none(), none()),
            ("V079", none(), none()),
            ("V082b", none(), json!({"seismicHorizontal": 0.1})),
            ("V084a", none(), none()),
            (
                "V086d",
                none(),
                json!({"tensionCrackStrength": "developed"}),
            ),
            ("V089", udls, none()),
            ("V098", none(), none()),
            ("V100", none(), none()),
            ("V107b", none(), none()),
        ]
    }

    /// Numbers of the debug output are the shortest that read back as the
    /// same double: equal strings are equal bits.
    fn bits(x: &impl std::fmt::Debug) -> String {
        format!("{x:?}")
    }

    #[test]
    fn a_simple_surface_gets_the_bits_of_the_general_passes_by_every_method() {
        let (mut simple, mut with_lambda, mut not_simple) = (0, 0, 0);
        for (id, extra, options) in models() {
            for (method, function) in [
                ("Bishop", "constant"),
                ("Janbu", "constant"),
                ("Morgenstern-Price", "constant"),
                ("Morgenstern-Price", "half-sine"),
            ] {
                let mut o = options.clone();
                o["method"] = json!(method);
                o["intersliceFunction"] = json!(function);
                let slope = analysed_model(id, extra.clone(), o);
                let mut scratch = EvalScratch::new();
                let step = 1 + slope.search().len() / 40;
                for plane in slope.search().iter().step_by(step) {
                    let mut a = plane.clone();
                    let mut b = plane.clone();
                    let solver = MpSolver::Iterative;
                    let ra = evaluate_plane(&slope, &mut a, solver, &mut scratch);
                    let was_simple = scratch.arrays.simple;
                    let rb =
                        general(|| evaluate_plane(&slope, &mut b, solver, &mut EvalScratch::new()));
                    assert_eq!(bits(&ra), bits(&rb), "{id} {method}");
                    assert_eq!(bits(&a), bits(&b), "{id} {method}");
                    if a.fos.is_some() && was_simple {
                        simple += 1;
                        let pairs = a.lff_array.as_deref().unwrap_or(&[]);
                        with_lambda += usize::from(pairs.iter().any(|p| p[0] != 0.0));
                    } else if a.fos.is_some() {
                        not_simple += 1;
                    }
                }
            }
        }
        assert!(simple > 1000, "{simple} simple surfaces");
        assert!(with_lambda > 500, "{with_lambda} with λ ≠ 0");
        assert!(not_simple > 0);
    }

    /// The solvers themselves, also where the search never takes them: far λ
    /// and first values, few iterations, no solution.
    #[test]
    fn the_solvers_give_the_bits_of_the_general_passes_at_any_lambda_and_start() {
        let (mut solved, mut unsolved) = (0, 0);
        for (id, extra, options) in models() {
            let mut options = options;
            options["method"] = json!("Morgenstern-Price");
            let slope = analysed_model(id, extra, options);
            let found: Vec<&Vec<Slice>> = slope
                .search()
                .iter()
                .filter_map(|p| p.slices.as_ref())
                .filter(|s| !s.is_empty())
                .collect();
            for &slices in found.iter().step_by(1 + found.len() / 6) {
                let points = slope.interslice_data_points();
                let ends = [slices[0].x_left, slices[slices.len() - 1].x_right];
                let function = slope.interslice_function();
                let mut p = SliceArrays::new();
                p.fill(slices, ends[0], ends[1], function, &points);
                let mut g = general(|| {
                    let mut g = SliceArrays::new();
                    g.fill(slices, ends[0], ends[1], function, &points);
                    g
                });
                assert!(!g.simple);
                let (sa, sb) = (&mut slices.clone(), &mut slices.clone());
                for lambda in [-1.2, -0.3, -0.0, 0.0, 0.1, 0.45, 1.2, 5.0] {
                    for start in [0.02, 0.7, 1.0, 3.0, 50.0] {
                        for iters in [0.0, 1.0, 3.0, 60.0] {
                            let tol = 1e-4;
                            let m = [
                                solve_fos_generic_moment(&mut p, sa, lambda, start, iters, tol),
                                solve_fos_generic_moment(&mut g, sb, lambda, start, iters, tol),
                            ];
                            assert_eq!(bits(&m[0]), bits(&m[1]), "{id} λ {lambda} from {start}");
                            assert_eq!(bits(&p.normals), bits(&g.normals), "{id} λ {lambda}");
                            let f = [
                                solve_fos_generic_force_circular(
                                    &mut p, sa, lambda, start, iters, tol,
                                ),
                                solve_fos_generic_force_circular(
                                    &mut g, sb, lambda, start, iters, tol,
                                ),
                            ];
                            assert_eq!(bits(&f[0]), bits(&f[1]), "{id} λ {lambda} from {start}");
                            assert_eq!(bits(&p.normals), bits(&g.normals), "{id} λ {lambda}");
                            // the two at once, from different first values
                            let other = start * 1.3;
                            let pair = [
                                solve_fos_both(&mut p, sa, lambda, start, other, iters, tol),
                                solve_fos_both(&mut g, sb, lambda, start, other, iters, tol),
                            ];
                            assert_eq!(bits(&pair[0]), bits(&pair[1]), "{id} λ {lambda}");
                            assert_eq!(bits(&pair[0].0), bits(&m[0]));
                            if p.simple {
                                solved += usize::from(m[0].fos.is_some());
                                unsolved += usize::from(m[0].fos.is_none());
                            }
                        }
                    }
                }
            }
        }
        assert!(solved > 1000 && unsolved > 0, "{solved} {unsolved}");
    }

    /// The angles are kept from one fill to the next: never another slice's.
    #[test]
    fn reused_arrays_hold_the_sines_and_tangents_of_their_own_slices() {
        let mut p = SliceArrays::new();
        let mut n = 0;
        for id in ["V003", "V021d", "V051", "V100"] {
            let slope = analysed_model(id, json!({}), json!({}));
            let points = slope.interslice_data_points();
            for s in slope.search().iter().filter_map(|p| p.slices.as_ref()) {
                let mut s = s.clone();
                if n % 7 == 0 && !s.is_empty() {
                    s[0].alpha = f64::NAN;
                    s[0].phi = f64::NAN;
                }
                p.fill(&s, 0.0, 1.0, slope.interslice_function(), &points);
                let fresh = |f: fn(f64) -> f64, of: fn(&Slice) -> f64| {
                    bits(&s.iter().map(|s| f(of(s))).collect::<Vec<_>>())
                };
                assert_eq!(bits(&p.cos_as), fresh(crate::js::math::cos, |s| s.alpha));
                assert_eq!(bits(&p.sin_as), fresh(crate::js::math::sin, |s| s.alpha));
                assert_eq!(bits(&p.tan_phis), fresh(crate::js::math::tan, |s| s.phi));
                n += 1;
            }
        }
        assert!(n > 100);
    }

    /// The interslice function is left out of the arrays by the method that
    /// is run, not by the method the slope is set to.
    #[test]
    fn morgenstern_price_uses_the_interslice_function_whatever_the_slopes_method() {
        let mp = json!({"method": "Morgenstern-Price", "intersliceFunction": "half-sine"});
        let slope = analysed_model("V003", json!({}), mp);
        let plane = slope.search().iter().find(|p| p.fos.is_some()).unwrap();
        let slices = plane.slices.as_ref().unwrap();
        let run = |method: &str, function: &str| {
            let o = json!({"method": method, "intersliceFunction": function});
            let slope = verification_model("V003", json!({}), o);
            let r = analyse_morgenstern_price(&slope, &mut slices.clone()).unwrap();
            assert!(r.fos.is_some());
            bits(&(r.fos, r.lff_array))
        };
        let expected = run("Morgenstern-Price", "half-sine");
        assert_eq!(run("Bishop", "half-sine"), expected);
        assert_eq!(run("Janbu", "half-sine"), expected);
        assert_ne!(run("Bishop", "constant"), expected);
    }
}
