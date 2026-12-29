//! Port of packages/engine/src/model/result-warnings.ts
//!
//! Warnings on an analysed slope: input the regions do not use as drawn,
//! and conditions on the critical surface under which the factor of safety
//! of a method of slices is open to question.

use crate::error::Result;
use crate::js;
use crate::math::polygon::outline_crossing;
use crate::model::drawdown::drawdown_notes;
use crate::model::input_limits::{clamped_options, option_notes};
use crate::model::reinforcement::short_embedments;
use crate::model::search::plane_key;
use crate::model::slope::{AnalysisOptionsPatch, SearchPlane, Slope};
use crate::model::solvers::{
    combined_slices_in_tension, evaluate_plane, janbu_correction_factor, solved_effective_normals,
    EvalScratch, MpSolver,
};
use crate::model::surface::{end_inclinations, END_ANGLE_TOLERANCE};
use crate::model::surface_slide::{frictional_surface_slide, surface_slide_message};
use crate::types::analysis::{
    AnalysisMethod, AnalysisWarning, AnalysisWarningCode, SearchMethod, SurfaceRejection,
};
use crate::types::geometry::Slice;
use crate::types::material::Material;
use std::f64::consts::PI;

/// m_α below which a slice is reported. Whitman and Bailey (1967) found
/// that Bishop's method can give unrealistic normal forces, and a factor of
/// safety too high, where m_α = cos α (1 + tan α tan φ / F) on a slice is
/// less than about 0.2; Duncan and Wright (2014, ch. 6) recommend checking
/// m_α and treating such surfaces with caution. The same term is in the
/// normal force of every method here (Janbu, Morgenstern–Price).
pub const M_ALPHA_WARNING_LIMIT: f64 = 0.2;

/// N′ below −NEGATIVE_NORMAL_TOLERANCE × the largest |N′| of the surface
/// counts as negative (a slice with N′ = 0 within rounding is not).
const NEGATIVE_NORMAL_TOLERANCE: f64 = 1e-6;

/// Text of "pile-bending-at-surface".
const PILE_BENDING_MESSAGE: &str = "The bending capacity of a pile limits its force by the moment at the slip surface. The largest moment is in the pile below the slip surface (Duncan, Wright & Brandon 2014; Poulos 1995) and is not checked here: check it separately.";

const BISHOP_NON_CIRCULAR_MESSAGE: &str = "Bishop's simplified method is defined for circular surfaces (Bishop 1955); on a non-circular surface (also the part of a composite circle along a firm base) its factor of safety depends on the moment axis. Use Spencer or Morgenstern-Price for them.";

/// The same, stronger, when the critical surface is from the optimisation,
/// which seeks the shapes where the method's factor is lowest.
const BISHOP_OPTIMISED_MESSAGE: &str = "Bishop's simplified method is defined for circular surfaces (Bishop 1955), and this critical surface comes from the non-circular optimization. On a non-circular surface the factor of safety depends on the moment axis and is not reliable, and the optimization can make it too low. Use Spencer or Morgenstern-Price, and compare with the factor of safety without the optimization.";

/// m_α of a slice at the factor of safety F (as the solvers form it).
fn m_alpha(s: &Slice, fos: f64) -> f64 {
    // A combined-method slice in equilibrium with its undrained strength has
    // tan φ = 0 in the equation that was solved.
    let tan_phi = if s.undrained_governs == Some(true) {
        0.0
    } else {
        js::math::tan(s.phi)
    };
    js::math::cos(s.alpha) + (js::math::sin(s.alpha) * tan_phi) / fos
}

/// Entry inclination (degrees) from which a Morgenstern–Price or Spencer
/// surface without complete equilibrium is put down to its steep entry.
pub const STEEP_ENTRY_LIMIT: f64 = 70.0;

/// Inclination of a surface at its entry (degrees, positive descending
/// into the slope): at the crack bottom when cut, on a circle from the
/// centre, on a polyline its first segment.
pub fn entry_inclination(p: &SearchPlane) -> f64 {
    if let Some(points) = p.points.as_ref().filter(|pts| pts.len() >= 2) {
        let [x0, y0] = points[0];
        let [x1, y1] = points[1];
        return (js::math::atan2(y0 - y1, x1 - x0) * 180.0) / PI;
    }
    let x = p.crack.unwrap_or(p.lc)[0];
    (js::math::asin(js::math::max(
        -1.0,
        js::math::min(1.0, (p.cx - x) / p.radius),
    )) * 180.0)
        / PI
}

/// Morgenstern–Price or Spencer found no complete equilibrium (no solution,
/// or only the closest pair) on surfaces whose entry is steeper than
/// STEEP_ENTRY_LIMIT: the cohesion along a nearly vertical base can only
/// hold the slice with tension at its base (a negative normal force), and
/// the moment and force factors then need not meet. A tension crack at a
/// limiting base inclination cuts that part off. None when this does not
/// apply (another method, a crack angle already set, no steep entry).
///
/// `planes` are the surfaces concerned: the critical one when it is a
/// closest pair, or those without a factor when no surface has one.
pub fn steep_entry_message(slope: &Slope, planes: &[&SearchPlane]) -> Option<String> {
    if slope.method() != AnalysisMethod::MorgensternPrice || slope.tension_crack_angle() > 0.0 {
        return None;
    }
    let steep: Vec<f64> = planes
        .iter()
        .map(|p| entry_inclination(p))
        .filter(|&a| a >= STEEP_ENTRY_LIMIT)
        .collect();
    if steep.is_empty() {
        return None;
    }
    let angle = js::num::to_fixed(js::math::max_of(&steep), 0);
    let what = if planes.len() == 1 {
        format!("the surface enters the slope at {angle}°")
    } else {
        format!(
            "{} of the surfaces enter the slope at up to {angle}°",
            steep.len()
        )
    };
    Some(format!(
        "Moment and force equilibrium do not meet where {what}: cohesion along a nearly vertical base can only hold it with tension at the base. A tension crack cutting off the steep part (Options › Crack at base angle, for example 60–70°) usually gives a solution."
    ))
}

/// The critical surface enters steeper than STEEP_ENTRY_LIMIT and slices on
/// its descending (entry) part have N′ < 0 or a low m_α: every method then
/// relies on tension at the base there, and Bishop and Janbu still give a
/// factor (on a φ = 0 slope with a vertical upper face 0.460 with Bishop,
/// against 0.426 with the steep part cut off at 70°; with c′ = 15 kPa and
/// φ′ = 25° 2.211 against 2.227). None when it does not apply.
pub fn steep_entry_tension_message(slope: &Slope, plane: &SearchPlane, n: usize) -> Option<String> {
    if slope.tension_crack_angle() > 0.0 || n == 0 {
        return None;
    }
    let angle = entry_inclination(plane);
    if angle < STEEP_ENTRY_LIMIT {
        return None;
    }
    let slices = if n == 1 {
        "a slice on its steep part relies".to_string()
    } else {
        format!("{n} slices on its steep part rely")
    };
    Some(format!(
        "The surface enters the slope at {}° and {slices} on tension at the base (N′ < 0 or a low m_α), which soil cannot take; the factor of safety is then unreliable (higher or lower than with the steep part cut off). A tension crack cutting off the steep part (Options › Crack at base angle, for example 60–70°) removes it.",
        js::num::to_fixed(angle, 0)
    ))
}

/// Share of the reported minimum by which the Bishop factor of a surface
/// left out must lie below it for the warning "lower-bishop-factor".
pub const LOWER_BISHOP_MARGIN: f64 = 0.01;

/// Morgenstern–Price (or Spencer) left circles out of the search because
/// they reached no equilibrium, and the lowest of their Bishop factors lies
/// below the reported minimum `fos` by more than LOWER_BISHOP_MARGIN: the
/// minimum may then be too high. On a φ = 0 circle Bishop's factor is exact
/// (moment equilibrium alone fixes it), also where no λ brings force
/// equilibrium to the same factor: on a 10 m, 60° slope with cu = 40 kPa and
/// γ = 18 kN/m³ the search ends at 1.239, and the lowest circle left out has
/// 1.189 (Bishop's own search: 1.168; Taylor's chart: 1.16). None when it
/// does not apply.
///
/// Not counted, as their Bishop factor says nothing:
/// - non-circular surfaces and composite circles (see "bishop-non-circular");
/// - a circle that Bishop's method rejects too (no convergence, a factor
///   ≤ 0, m_α ≤ 0), or left out for another reason than equilibrium (also
///   one that reached it and was rejected for m_α ≤ 0: `converged`);
/// - a circle that relies on tension at a base with friction (N′ < 0 where
///   tan φ′ > 0, as "negative-effective-normal"): the tension there takes
///   part of the resistance away, or adds to it, and F with it. Where φ = 0
///   the resistance does not depend on N′, nor where the undrained strength
///   of a combined analysis governs (with N′ < 0 only when c′ is above cu).
///
/// The Bishop factor each evaluation starts from (the point λ = 0 of
/// `lff_array`) picks the candidates, so an ordinary search costs one look
/// at its surfaces. They are then evaluated by Bishop's method, the lowest
/// first until one counts: the factor is the one a Bishop analysis gives,
/// which can lie above the starting one and so above the limit.
fn lower_bishop_message(slope: &Slope, fos: f64) -> Result<Option<String>> {
    // (says it and saves the scan: with Bishop and Janbu no surface has an
    // lff_array, and new options clear the search of another method)
    if slope.method() != AnalysisMethod::MorgensternPrice {
        return Ok(None);
    }
    let limit = (1.0 - LOWER_BISHOP_MARGIN) * fos;
    let mut left_out: Vec<(f64, &SearchPlane)> = slope
        .search()
        .iter()
        .filter(|p| {
            p.rejection == Some(SurfaceRejection::NotConverged)
                && p.converged == Some(false)
                && p.points.is_none()
                && p.composite.is_none()
        })
        .filter_map(|p| {
            let at_zero = p.lff_array.iter().flatten().find(|e| e[0] == 0.0)?;
            (at_zero[1] > 0.0 && at_zero[1] < limit).then_some((at_zero[1], p))
        })
        .collect();
    if left_out.is_empty() {
        return Ok(None);
    }
    left_out.sort_by(|a, b| a.0.total_cmp(&b.0));

    let mut bishop = slope.clone();
    bishop.set_search_results(Vec::new());
    bishop.update_analysis_options(&AnalysisOptionsPatch {
        method: Some(AnalysisMethod::Bishop.into()),
        ..Default::default()
    })?;
    let mut scratch = EvalScratch::new();
    for (_, p) in left_out {
        let mut plane = p.clone();
        evaluate_plane(&bishop, &mut plane, MpSolver::default(), &mut scratch)?;
        let (Some(f), Some(mut slices)) = (plane.fos, plane.slices.take()) else {
            continue;
        };
        if f >= limit || tension_with_friction(&bishop, &mut slices, f) {
            continue;
        }
        let entry = plane.crack.unwrap_or(plane.lc);
        return Ok(Some(format!(
            "The minimum may be too high: a circle left out because it did not reach equilibrium, from {} to {}, has F = {} with Bishop's method, below the reported {}. Run Bishop to compare.",
            show_point(slope.to_model_x(entry[0])?, entry[1]),
            show_point(slope.to_model_x(plane.rc[0])?, plane.rc[1]),
            js::num::to_fixed(f, 3),
            js::num::to_fixed(fos, 3)
        )));
    }
    Ok(None)
}

/// Whether a slice of a surface solved at `fos` has N′ < 0 on a base with
/// friction (φ′ > 0, the undrained strength of a combined analysis not
/// governing).
fn tension_with_friction(slope: &Slope, slices: &mut [Slice], fos: f64) -> bool {
    let Some(normals) = solved_effective_normals(slope, slices, fos, None) else {
        return true;
    };
    let limit = negative_normal_limit(&normals);
    slices
        .iter()
        .zip(&normals)
        .any(|(s, &n)| n < limit && s.phi > 0.0 && s.undrained_governs != Some(true))
}

/// N′ below this counts as negative (see NEGATIVE_NORMAL_TOLERANCE).
fn negative_normal_limit(normals: &[f64]) -> f64 {
    let scale = js::math::max_of(&normals.iter().map(|n| n.abs()).collect::<Vec<f64>>());
    -NEGATIVE_NORMAL_TOLERANCE * scale
}

fn slices_text(n: usize, verb: [&str; 2]) -> String {
    format!(
        "{n} {} of the critical surface {}",
        if n == 1 { "slice" } else { "slices" },
        if n == 1 { verb[0] } else { verb[1] }
    )
}

/// Text of "drawdown-shansep-not-checked".
fn drawdown_shansep_message(names: &[&str]) -> String {
    format!(
        "Rapid drawdown: the critical surface runs through SHANSEP soil ({}), which takes the undrained strength of its effective stress before drawdown. That strength is not compared with a drained strength after drawdown; the three-stage procedure uses the lower of the two (Duncan, Wright & Brandon 2014). The factor of safety may be too high where the effective stress after drawdown is low.",
        names.join(", ")
    )
}

/// Text of "drawdown-no-envelope".
fn drawdown_no_envelope_message(names: &[&str]) -> String {
    format!(
        "Rapid drawdown: the critical surface runs through Mohr-Coulomb soil with cohesion and no drawdown envelope ({}). It is taken as free-draining, with its drained strength and the water after drawdown. Soil with a permeability of 10⁻⁴ cm/s or more can usually be assumed to drain (Duncan, Wright & Brandon 2014; EM 1110-2-1902); give the material a drawdown envelope if it does not drain during the drawdown.",
        names.join(", ")
    )
}

/// Text of "combined-undrained-in-tension".
fn combined_in_tension_message(n: usize) -> String {
    format!(
        "{} the undrained strength of a combined material because the drained strength is negative (tension at the base). The guidance takes the lower of the drained and undrained strength for every part of the slip surface (SGI Vägledning 8; TK Geo 11) and does not treat a negative drained strength. Check the pore pressure at these slices, and consider a tension crack if they are near the crest.",
        slices_text(n, ["takes", "take"])
    )
}

/// Text of "reinforcement-short-embedment", for the elements at these indices.
fn short_embedment_message(elements: &[usize]) -> String {
    let numbers: Vec<String> = elements.iter().map(|k| (k + 1).to_string()).collect();
    let (names, reach, carry, them) = match numbers.as_slice() {
        [one] => (one.clone(), "reaches", "carries", "it"),
        [rest @ .., last] => (
            format!("{} and {last}", rest.join(", ")),
            "reach",
            "carry",
            "them",
        ),
        [] => return String::new(),
    };
    format!(
        "Reinforcement {names} {reach} less than the minimum embedment length behind the critical surface and {carry} no force there (FHWA-NHI-10-025, 2009, p. 9-14: only reinforcement that extends 1 m beyond the surface counts). Make {them} longer, or change the minimum embedment."
    )
}

/// Text of "crack-depth-not-settled".
fn crack_not_settled_message(n: usize) -> String {
    format!(
        "{} no factor of safety because the depth of the tension crack with developed strength did not settle; the minimum may be too high. This happens where a stiff upper layer lies on weaker soil. Compare with full strength, or with an entered crack depth no larger than the thickness of the upper layer (EM 1110-2-1902, p. C-36).",
        if n == 1 {
            "1 trial surface has".to_string()
        } else {
            format!("{n} trial surfaces have")
        }
    )
}

/// Whether drained strength with friction governs at a slice's base: φ′ > 0
/// and, in a combined analysis, not the undrained strength. Not a curved
/// strength envelope (Hoek–Brown, a shear-normal function): the sources of
/// "steep-drained-end" give the failure angles for one φ′.
fn drained_friction(s: &Slice) -> bool {
    s.phi > 0.0
        && s.undrained_governs != Some(true)
        && s.hoek_brown.is_none()
        && s.shear_normal.is_none()
}

/// The critical surface is steeper at an end than the failure angle of the
/// soil there, where drained strength governs, and that end has no largest
/// angle in the options. None when it does not apply.
///
/// Sources, read in the original:
/// - SGI Vägledning 8 (2023), pp. 57–58: "Antagandet av en cirkulär-
///   cylindrisk glidyta kan medföra att glidytor i såväl aktiv- som
///   passivzoner blir brantare än de brottvinklar som uppstår vid respektive
///   typ av brott i friktionsjord. Detta medför beräkningsfel i de fall där
///   dränerad skjuvhållfasthet är dimensionerande i dessa zoner. Då bör in-
///   och utfallsvinklarna begränsas". It gives no angles there. Its annex on
///   clay (Tillämpningsbilaga 1, p. 30) has failure planes at 45° − φ′/2 to
///   the direction of the largest principal stress.
/// - USACE EM 1110-2-1902 (2003): 45° − φ′/2 for the exit (eq. C-32,
///   p. C-34), where the ground and the interslice force are horizontal;
///   45° + φ′D/2 and 45° − φ′D/2 for the ends of a wedge (p. C-8), "only
///   appropriate where the top surfaces of the active and passive wedges are
///   horizontal but provides reasonable results for gently inclined slopes"
///   (p. C-10).
/// - Duncan, Wright & Brandon (2014), p. 241: a steep exit is best remedied
///   by an inclination closer to that of the shear plane for passive earth
///   pressures.
///
/// The angle at failure has φ′ in full, not φ′D = atan(tan φ′/F): SGI's
/// words are the angles "vid brott", and eq. C-32 has φ′. Implementation
/// choices: φ′ is the one the analysis uses (divided by the partial factor,
/// as in the block search), of the end slice's base; the inclination is that
/// of `end_inclinations`; the inclination of the ground is not considered.
pub fn steep_drained_end_message(
    slope: &Slope,
    plane: &SearchPlane,
    slices: &[Slice],
) -> Option<String> {
    let [entry, exit] = end_inclinations(plane, slices)?;
    let part = |s: &Slice, angle: f64, max: Option<f64>, sign: f64| -> Option<String> {
        let failure = 45.0 + (sign * (s.phi * 180.0)) / PI / 2.0;
        if max.is_some() || !drained_friction(s) || angle <= failure + END_ANGLE_TOLERANCE {
            return None;
        }
        Some(format!(
            "{}° at the {} (45° {} φ′/2 = {}°)",
            js::num::to_fixed(angle, 1),
            if sign > 0.0 { "entry" } else { "exit" },
            if sign > 0.0 { "+" } else { "−" },
            js::num::to_fixed(failure, 1)
        ))
    };
    let entry = part(slices.first()?, entry, slope.max_entry_angle(), 1.0);
    let exit = part(slices.last()?, exit, slope.max_exit_angle(), -1.0);
    let angles = match (&entry, &exit) {
        (Some(_), Some(_)) => "the largest entry and exit angles",
        (Some(_), None) => "the largest entry angle",
        (None, Some(_)) => "the largest exit angle",
        (None, None) => return None,
    };
    let crack = if entry.is_some() {
        ", or cut off the steep part at the crest with a tension crack (Options › Crack at base angle)"
    } else {
        ""
    };
    // (a limit only leaves circles out, and the end of a circle cannot be
    // flattened alone: EM 1110-2-1902, p. C-34; Duncan, Wright & Brandon
    // 2014, p. 240)
    let circles = if plane.points.is_none() {
        " On circles a limit can only raise the factor of safety: compare with the non-circular optimization."
    } else {
        ""
    };
    let parts: Vec<String> = [entry, exit].into_iter().flatten().collect();
    Some(format!(
        "The critical surface is steeper than the failure angle of the soil where drained strength governs: {}. The factor of safety may be wrong (SGI Vägledning 8, pp. 57–58). Set {angles} (Options › Search){crack}.{circles}",
        parts.join(" and ")
    ))
}

/// Warning text for a dangling boundary, numbered from 1 as the user knows it.
pub fn dangling_boundary_message(n: usize) -> String {
    format!(
        "Material boundary {n} ends inside a region and does not split it; check its end points."
    )
}

/// Tolerance, as a fraction of the ground's width, within which an end of
/// the critical surface counts as at an end of its search range. The
/// searches put a surface at the end of a range (the grid's outer points,
/// the local search and the optimisation clamped to it) when the factor of
/// safety still falls towards it; the local search's last steps can leave
/// it a little inside (5e-5 m on a 50 m model). A minimum inside the range
/// is not found this close to its end by chance. On the verification
/// problems 1e-6 to 1e-3 flag the same analyses.
const SEARCH_EDGE_TOLERANCE: f64 = 1e-4;

/// Tolerance (°) within which a block surface's end segment counts as at an
/// end of its angle range (the draws are clamped to the range).
const SEARCH_EDGE_ANGLE_TOLERANCE: f64 = 1e-6;

/// The critical surface lies on the edge of the search space: its entry or
/// exit at an end of the entry or exit range of the search limits, or, for
/// a block surface as drawn (not optimised), an end segment at an end of
/// its angle range or a base point at an end of a search object that is a
/// line. The minimum may then lie outside, where the search did not look.
/// None when it does not apply.
///
/// Conservative: only ends that could be widened count. Not
/// - custom surfaces, and analyses of custom surfaces only (nothing searched);
/// - a range of one point (fixed on purpose);
/// - an end of a range on the model's edge or beyond (the ground ends there),
///   on a vertex of the ground (the toe, the crest, a trench's bottom: the
///   factor of safety has a kink there and its minimum often lies on the
///   vertex) or at the edge of a load (the same);
/// - an angle range ending at 0° or 90°, and a search object whose end lies
///   on the edge of the soil (the model's edge, the ground).
///
/// The radius (sagitta) of the circles has no limit to widen: the local
/// search and the refinement go deeper or shallower than the grid as far as
/// the circles stay in the model. Left and right are in model space.
pub fn search_edge_message(slope: &Slope, crit: &SearchPlane) -> Option<String> {
    if slope.custom_planes_only() || crit.custom_plane.is_some() {
        return None;
    }
    let ground = slope.surface_line_xy()?;
    if ground.x.len() < 2 {
        return None;
    }
    // a surface added as an individual plane through the API
    let key = plane_key(crit);
    if slope
        .individual_planes()
        .iter()
        .any(|p| plane_key(p) == key)
    {
        return None;
    }
    let x0 = js::math::min_of(&ground.x);
    let x1 = js::math::max_of(&ground.x);
    let tol = SEARCH_EDGE_TOLERANCE * (x1 - x0);
    if !(tol > 0.0) {
        return None;
    }
    let kinks: Vec<f64> = ground
        .x
        .iter()
        .copied()
        .chain(slope.line_loads().iter().map(|l| l.x))
        .chain(slope.udls().iter().flat_map(|u| [u.x1, u.x2]))
        .collect();
    // An end of a range the search could be widened past.
    let widenable =
        |x: f64| x > x0 + tol && x < x1 - tol && !kinks.iter().any(|&k| (k - x).abs() <= tol);
    // (canonical left/right to model space)
    let side = |left: bool| {
        if left != slope.mirrored() {
            "left"
        } else {
            "right"
        }
    };
    let mut parts: Vec<String> = Vec::new();
    let mut widen: Vec<&str> = Vec::new();

    let [entry_l, entry_r, exit_l, exit_r] = slope.limits();
    for (what, x, lo, hi) in [
        ("entry", crit.lc[0], entry_l, entry_r),
        ("exit", crit.rc[0], exit_l, exit_r),
    ] {
        if !(hi - lo > tol) {
            continue;
        }
        // Some(true): at the (canonical) left end
        let end = if (x - lo).abs() <= tol && widenable(lo) {
            Some(true)
        } else if (x - hi).abs() <= tol && widenable(hi) {
            Some(false)
        } else {
            None
        };
        if let Some(left) = end {
            parts.push(format!("{what} at the {} end of its range", side(left)));
        }
    }
    if !parts.is_empty() {
        widen.push("the search limits");
    }
    block_edge_parts(slope, crit, tol, &mut parts, &mut widen);
    if parts.is_empty() {
        return None;
    }
    let widen = match widen.len() {
        1 => widen[0].to_string(),
        n => format!("{} and {}", widen[..n - 1].join(", "), widen[n - 1]),
    };
    Some(format!(
        "The critical surface lies on the edge of the search limits ({}); the minimum may lie outside. Widen {widen}.",
        parts.join("; ")
    ))
}

/// The critical surface enters or exits at an end of the ground surface,
/// the model's edge: the mechanism may reach further than the model does,
/// and a wider model can then have a lower factor of safety. The search
/// limits cannot be widened there (search_edge_message leaves these ends
/// out), the model can. Left and right are in model space. None when it
/// does not apply; not for custom surfaces, as search_edge_message.
pub fn model_edge_message(slope: &Slope, crit: &SearchPlane) -> Option<String> {
    if slope.custom_planes_only() || crit.custom_plane.is_some() {
        return None;
    }
    let ground = slope.surface_line_xy()?;
    if ground.x.len() < 2 {
        return None;
    }
    let key = plane_key(crit);
    if slope
        .individual_planes()
        .iter()
        .any(|p| plane_key(p) == key)
    {
        return None;
    }
    let x0 = js::math::min_of(&ground.x);
    let x1 = js::math::max_of(&ground.x);
    let tol = SEARCH_EDGE_TOLERANCE * (x1 - x0);
    if !(tol > 0.0) {
        return None;
    }
    // (canonical left/right to model space)
    let side = |left: bool| {
        if left != slope.mirrored() {
            "left"
        } else {
            "right"
        }
    };
    let mut parts: Vec<String> = Vec::new();
    let mut sides: Vec<&str> = Vec::new();
    for (what, x) in [("enters", crit.lc[0]), ("exits", crit.rc[0])] {
        let left = if (x - x0).abs() <= tol {
            true
        } else if (x - x1).abs() <= tol {
            false
        } else {
            continue;
        };
        parts.push(format!("{what} at the {} edge", side(left)));
        if !sides.contains(&side(left)) {
            sides.push(side(left));
        }
    }
    if parts.is_empty() {
        return None;
    }
    let extend = if sides.len() == 1 {
        format!("to the {}", sides[0])
    } else {
        "on both sides".to_string()
    };
    Some(format!(
        "The critical surface {} of the model, where the ground ends; a wider model may have a lower factor of safety. Extend the model {extend} and run again.",
        parts.join(" and ")
    ))
}

/// Share of the ground's length below which the critical surface's
/// entry–exit distance counts as local (local_surface_message).
pub const LOCAL_SURFACE_SHARE: f64 = 0.02;

/// The critical surface is very short against the model: from entry to exit
/// less than LOCAL_SURFACE_SHARE of the ground's length, as under a line
/// load or at a small step in the ground. Its factor is that of a local
/// failure there, not of the slope. None when it does not apply; not for
/// custom surfaces.
pub fn local_surface_message(slope: &Slope, crit: &SearchPlane) -> Option<String> {
    if slope.custom_planes_only() || crit.custom_plane.is_some() {
        return None;
    }
    let ground = slope.surface_line_xy()?;
    if ground.x.len() < 2 {
        return None;
    }
    // a surface added as an individual plane through the API: given on purpose
    let key = plane_key(crit);
    if slope
        .individual_planes()
        .iter()
        .any(|p| plane_key(p) == key)
    {
        return None;
    }
    let length = js::math::max_of(&ground.x) - js::math::min_of(&ground.x);
    let dist = js::math::hypot(&[crit.rc[0] - crit.lc[0], crit.rc[1] - crit.lc[1]]);
    if !(length > 0.0) || !(dist < LOCAL_SURFACE_SHARE * length) {
        return None;
    }
    Some(format!(
        "The critical surface is only {} m from entry to exit: a local failure (under a load, at a step in the ground), not the slope's. For the stability of the slope, set a minimum entry–exit distance or slip depth (Options › Search).",
        js::num::to_fixed(dist, 2)
    ))
}

/// The block search's part of search_edge_message: a block surface as drawn
/// (not optimised) with an end segment at an end of its angle range (not 0°
/// or 90°), or a base point at an end of a search object that is a line,
/// where the line could go on in the soil.
fn block_edge_parts(
    slope: &Slope,
    crit: &SearchPlane,
    tol: f64,
    parts: &mut Vec<String>,
    widen: &mut Vec<&'static str>,
) {
    if slope.search_method() != SearchMethod::Block || crit.optimised == Some(true) {
        return;
    }
    let Some(pts) = crit.points.as_deref().filter(|p| p.len() >= 3) else {
        return;
    };
    let n = pts.len();
    let degrees = |dy: f64, dx: f64| (js::math::atan2(dy, dx) * 180.0) / PI;
    let active = degrees(pts[0][1] - pts[1][1], pts[1][0] - pts[0][0]);
    let passive = degrees(pts[n - 1][1] - pts[n - 2][1], pts[n - 1][0] - pts[n - 2][0]);
    let t = SEARCH_EDGE_ANGLE_TOLERANCE;
    let mut angles = false;
    for (what, angle, range) in [
        ("upslope end angle", active, slope.block_active_angle()),
        ("downslope end angle", passive, slope.block_passive_angle()),
    ] {
        let Some([lo, hi]) = range else {
            continue;
        };
        if !(hi - lo > t) {
            continue;
        }
        let end = if (angle - lo).abs() <= t && lo > t {
            "lower"
        } else if (angle - hi).abs() <= t && hi < 90.0 - t {
            "upper"
        } else {
            continue;
        };
        parts.push(format!("{what} at the {end} end of its range"));
        angles = true;
    }
    if angles {
        widen.push("the end angle ranges");
    }
    let base = &pts[1..n - 1];
    let at_line_end = slope.block_search_objects().iter().any(|o| {
        if o.len() != 2 {
            return false;
        }
        [(o[0], o[1]), (o[1], o[0])].iter().any(|&(end, other)| {
            if !base
                .iter()
                .any(|p| js::math::hypot(&[p[0] - end[0], p[1] - end[1]]) <= tol)
            {
                return false;
            }
            // a little further along the line: still in the soil?
            let x = end[0] + 0.01 * (end[0] - other[0]);
            let y = end[1] + 0.01 * (end[1] - other[1]);
            slope.is_inside_external_boundary(x, y)
                && slope
                    .get_external_y_intersection(x)
                    .is_ok_and(|g| g.is_finite() && y < g)
        })
    });
    if at_line_end {
        parts.push("a base point at an end of its search object".to_string());
        widen.push("the search objects");
    }
}

/// The outline (in model space) crosses itself (outline_crossing). The
/// ground surface is then not the line through its upper points, nor the
/// soil below it what is drawn, and nothing in the analysis stops on it.
/// Used for the result's warning and for `validate`'s.
pub fn outline_crossing_message(coords: &[[f64; 2]]) -> Option<String> {
    let [x, y] = outline_crossing(coords)?;
    Some(format!(
        "The exterior boundary crosses itself near {}: the ground surface and the regions are not what its points show, and the factor of safety is not reliable. Check the order and the position of its points.",
        show_point(x, y)
    ))
}

/// "(8.182, 7.273)": a point, to the millimeter.
pub(crate) fn show_point(x: f64, y: f64) -> String {
    let fmt = |v: f64| js::num::to_string(js::math::round(v * 1000.0) / 1000.0);
    format!("({}, {})", fmt(x), fmt(y))
}

/// Warnings for an analysed slope (after analyse_slope):
///
/// - "outline-crosses-itself": the exterior boundary crosses itself
///   (outline_crossing_message).
/// - "dangling-boundary": a material boundary with an end inside a region
///   (off the outline and every other boundary after snapping) does not
///   split it, so the layer it was meant to bound is not in the model.
/// - "negative-effective-normal": slices of the critical surface with
///   N′ < 0 at the base. Tension at the base is not physical for soil; it
///   usually means a tension crack is missing near the crest (Duncan and
///   Wright 2014, ch. 6 and 14).
/// - "low-m-alpha": slices of the critical surface with m_α below
///   M_ALPHA_WARNING_LIMIT (Whitman and Bailey 1967).
/// - "bishop-non-circular": Bishop's simplified method on a non-circular
///   critical surface (a custom polyline or the non-circular optimisation).
///   Bishop (1955) derived the method for a circle, on which the base
///   normal forces pass through the centre. On a polyline the moment
///   equation is taken about an axis point and the normal forces have
///   moment arms (Fredlund and Krahn 1977); with no interslice shear,
///   horizontal force equilibrium is not satisfied, so the factor depends
///   on the axis. Spencer (1967) and Morgenstern and Price (1965) satisfy
///   both and do not. A surface from the optimisation gets a stronger text.
/// - "frictional-surface-slide": a face of the ground surface in soil with
///   c′ = 0, dipping in the analysed direction within the search limits,
///   whose infinite-slope factor tan φ′/tan β is below the critical
///   surface's (surface_slide.rs); the search does not reach such thin slides.
/// - "shallow-cohesionless-surface": the critical surface is a shallow
///   slide, its base on average less than shallow_depth_limit (1 m, or a
///   tenth of the ground relief around it when larger) below the ground,
///   with at least half its base in cohesionless soil (c′ = 0, φ′ > 0, no
///   undrained strength of a combined analysis): in a loose fill, a road
///   bank's edge or a thin cohesionless layer the search finds such a slide
///   before any deeper mechanism. Its factor may be the one sought; when the
///   stability of the slope as a whole is, a minimum slip depth, slip
///   area or entry–exit distance (Options › Search) analyses the deeper
///   surfaces. Not with "frictional-surface-slide", which already names the
///   face.
/// - "steep-entry-no-equilibrium": Morgenstern–Price or Spencer found no
///   complete equilibrium on a surface entering steeper than
///   STEEP_ENTRY_LIMIT (steep_entry_message): the critical surface is a
///   closest pair, or no surface has a factor at all.
/// - "lower-bishop-factor": Morgenstern–Price or Spencer left out a circle
///   without equilibrium whose Bishop factor is lower than the minimum by
///   more than LOWER_BISHOP_MARGIN (lower_bishop_message): the minimum may
///   be too high.
/// - "steep-entry-tension": the critical surface enters steeper than
///   STEEP_ENTRY_LIMIT and slices on its entry side rely on tension
///   (N′ < 0 or low m_α), with any method (steep_entry_tension_message).
/// - "search-edge": the critical surface lies on the edge of the search
///   space, at an end of a search range that could be widened
///   (search_edge_message): the minimum may lie outside.
/// - "local-surface": the critical surface is shorter from entry to exit
///   than LOCAL_SURFACE_SHARE of the ground's length
///   (local_surface_message). Not beside "frictional-surface-slide" or
///   "shallow-cohesionless-surface", which say the same of their case.
/// - "model-edge": the critical surface enters or exits at an end of the
///   ground surface, the model's edge (model_edge_message): a wider model
///   may have a lower factor.
/// - "pile-bending-at-surface": a pile has a bending capacity, which limits
///   its force by the moment at the slip surface (M / arm); the largest
///   moment is in the part of the pile below the slip surface (Duncan,
///   Wright & Brandon 2014, pp. 267–269; Poulos 1995, p. 811) and is not
///   checked.
///
/// - "drawdown-shansep-not-checked": rapid drawdown with a base in SHANSEP
///   soil, whose undrained strength (of the effective stress before
///   drawdown) is not compared with a drained one. "For the third stage, the
///   drained or undrained strength is used, whichever is lower, to be
///   conservative" (Duncan, Wright & Brandon 2014, p. 171).
/// - "drawdown-no-envelope": rapid drawdown with a base in Mohr-Coulomb soil
///   with cohesion and no drawdown envelope, which is taken as
///   free-draining. "Most soils with coefficients of permeability of
///   10⁻⁴ cm/s or more can be assumed to drain under normal rates of
///   drawdown", others where the time factor T = cv·t/D² is 3 or more
///   (Duncan, Wright & Brandon 2014, p. 169, eq. 9.1; the same permeability
///   in USACE EM 1110-2-1902 (2003), p. 2-11). Not with φ = 0 or the
///   undrained strength of a combined analysis: these are not drained.
/// - "combined-undrained-in-tension": slices in a combined material that take
///   the undrained strength because the drained one is negative
///   (combined_slices_in_tension). The guidance takes the lower of the two
///   for every part of the slip surface (SGI Vägledning 8, p. 49; TK Geo 11,
///   section 2.2.2) and does not say what a negative drained strength is.
/// - "reinforcement-short-embedment": elements with interface pullout that
///   carry nothing on the critical surface because they reach less than
///   their minimum embedment length behind it (reinforcement.rs,
///   short_embedments; FHWA-NHI-10-025, 2009, p. 9-14).
/// - "crack-depth-not-settled": trial surfaces that lost their factor to a
///   crack depth that did not settle (solvers.rs,
///   evaluate_developed_crack), with their number.
/// - "steep-drained-end": the critical surface is steeper at its entry than
///   45° + φ′/2 or at its exit than 45° − φ′/2, where drained strength
///   governs and the option `maxEntryAngle` or `maxExitAngle` for that end is
///   not set (steep_drained_end_message; SGI Vägledning 8, pp. 57–58; USACE
///   EM 1110-2-1902, 2003, eq. C-32).
///
/// Only the critical surface is checked (all surfaces when none solved, and
/// those left out for "lower-bishop-factor").
/// `effective_normals` are its base N′ when the caller already has them
/// (solved_effective_normals); otherwise they are solved here, on a copy of
/// its slices: TypeScript's solve also rewrites `undrainedGoverns` on the
/// slope's own slices, which m_α below then reads; here the copy's flags
/// are read and the slope is left as it was.
pub fn analysis_warnings(
    slope: &Slope,
    effective_normals: Option<&[f64]>,
) -> Result<Vec<AnalysisWarning>> {
    let mut warnings: Vec<AnalysisWarning> = Vec::new();
    let warn = |code, message: String| AnalysisWarning {
        code,
        message,
        count: None,
        boundary_index: None,
    };
    let (px, py) = slope.external_boundary_xy();
    let outline = px
        .iter()
        .zip(py)
        .map(|(&x, &y)| Ok([slope.to_model_x(x)?, y]))
        .collect::<Result<Vec<[f64; 2]>>>()?;
    if let Some(m) = outline_crossing_message(&outline) {
        warnings.push(warn(AnalysisWarningCode::OutlineCrossesItself, m));
    }
    for m in clamped_options(slope) {
        warnings.push(warn(AnalysisWarningCode::OptionClamped, m));
    }
    for m in slope.input_notes() {
        warnings.push(warn(AnalysisWarningCode::UnusualInput, m.clone()));
    }
    for n in option_notes(slope.options_given()) {
        warnings.push(warn(AnalysisWarningCode::UnusualInput, n.message));
    }
    for &i in slope.dangling_boundaries() {
        warnings.push(AnalysisWarning {
            boundary_index: Some(i),
            ..warn(
                AnalysisWarningCode::DanglingBoundary,
                dangling_boundary_message(i + 1),
            )
        });
    }

    let crit = slope.search().iter().find(|p| p.fos.is_some());
    if crit.is_some() && slope.piles().iter().any(|p| p.moment_capacity.is_some()) {
        warnings.push(warn(
            AnalysisWarningCode::PileBendingAtSurface,
            PILE_BENDING_MESSAGE.to_string(),
        ));
    }
    let not_settled = slope
        .search()
        .iter()
        .filter(|p| p.rejection == Some(SurfaceRejection::CrackDepthNotSettled))
        .count();
    if not_settled > 0 && crit.is_some() {
        warnings.push(warn(
            AnalysisWarningCode::CrackDepthNotSettled,
            crack_not_settled_message(not_settled),
        ));
    }
    if let Some(crit) = crit {
        if slope.method() == AnalysisMethod::Bishop
            && (crit.points.is_some() || crit.composite.is_some())
        {
            warnings.push(warn(
                AnalysisWarningCode::BishopNonCircular,
                if crit.optimised == Some(true) {
                    BISHOP_OPTIMISED_MESSAGE
                } else {
                    BISHOP_NON_CIRCULAR_MESSAGE
                }
                .to_string(),
            ));
        }
    }
    let slide = match crit {
        Some(_) => frictional_surface_slide(slope, true)?,
        None => None,
    };
    let surface_slide = match (&slide, crit.and_then(|c| c.fos)) {
        (Some(s), Some(f)) => s.factor_of_safety < f,
        _ => false,
    };
    if surface_slide {
        let (s, f) = (
            slide.as_ref().expect("checked"),
            crit.and_then(|c| c.fos).expect("checked"),
        );
        warnings.push(warn(
            AnalysisWarningCode::FrictionalSurfaceSlide,
            surface_slide_message(s, f),
        ));
    }
    if let Some(crit) = crit {
        if let (Some(fos), false, Some(slices)) = (crit.fos, surface_slide, crit.slices.as_deref())
        {
            if !slices.is_empty() {
                if let Some(shallow) = shallow_cohesionless_message(
                    slices,
                    slope.materials(),
                    fos,
                    local_relief(slope, slices),
                ) {
                    warnings.push(warn(
                        AnalysisWarningCode::ShallowCohesionlessSurface,
                        shallow,
                    ));
                }
            }
        }
    }
    let steep_entry = match crit {
        Some(crit) => {
            if crit.closest_pair == Some(true) {
                steep_entry_message(slope, &[crit])
            } else {
                None
            }
        }
        None => {
            let planes: Vec<&SearchPlane> = slope
                .search()
                .iter()
                .filter(|p| {
                    p.fos.is_none() && p.converged == Some(false) && p.below_min_size != Some(true)
                })
                .collect();
            steep_entry_message(slope, &planes)
        }
    };
    if let Some(m) = &steep_entry {
        warnings.push(warn(
            AnalysisWarningCode::SteepEntryNoEquilibrium,
            m.clone(),
        ));
    }
    if let Some(fos) = crit.and_then(|c| c.fos) {
        if let Some(m) = lower_bishop_message(slope, fos)? {
            warnings.push(warn(AnalysisWarningCode::LowerBishopFactor, m));
        }
    }
    if let Some(m) = crit.and_then(|c| search_edge_message(slope, c)) {
        warnings.push(warn(AnalysisWarningCode::SearchEdge, m));
    }
    if let Some(m) = crit.and_then(|c| model_edge_message(slope, c)) {
        warnings.push(warn(AnalysisWarningCode::ModelEdge, m));
    }
    let Some(crit) = crit else {
        return Ok(warnings);
    };
    let Some(crit_slices) = crit.slices.as_deref().filter(|s| !s.is_empty()) else {
        return Ok(warnings);
    };
    let fos = crit.fos.expect("the critical plane has a factor");

    let drawdown = drawdown_notes(slope, crit_slices)?;
    if !drawdown.shansep.is_empty() {
        warnings.push(warn(
            AnalysisWarningCode::DrawdownShansepNotChecked,
            drawdown_shansep_message(&drawdown.shansep),
        ));
    }
    if !drawdown.no_envelope.is_empty() {
        warnings.push(warn(
            AnalysisWarningCode::DrawdownNoEnvelope,
            drawdown_no_envelope_message(&drawdown.no_envelope),
        ));
    }
    let in_tension = combined_slices_in_tension(slope, crit_slices, fos, crit.lff_array.as_deref());
    if in_tension > 0 {
        warnings.push(AnalysisWarning {
            count: Some(in_tension),
            ..warn(
                AnalysisWarningCode::CombinedUndrainedInTension,
                combined_in_tension_message(in_tension),
            )
        });
    }
    let short = short_embedments(slope, crit_slices);
    if !short.is_empty() {
        warnings.push(warn(
            AnalysisWarningCode::ReinforcementShortEmbedment,
            short_embedment_message(&short),
        ));
    }

    // (solved on a copy: see the documentation above)
    let mut solved_copy: Option<Vec<Slice>> = None;
    let normals: Option<Vec<f64>> = match effective_normals {
        Some(n) => Some(n.to_vec()),
        None => {
            let mut copy = crit_slices.to_vec();
            let n = solved_effective_normals(slope, &mut copy, fos, crit.lff_array.as_deref());
            solved_copy = Some(copy);
            n
        }
    };
    let slices: &[Slice] = solved_copy.as_deref().unwrap_or(crit_slices);
    // Slices on the entry side (base descending into the slope) that rely
    // on tension at the base: N′ < 0 or a low m_α.
    let mut entry_tension = vec![false; slices.len().max(normals.as_ref().map_or(0, |n| n.len()))];
    if let Some(normals) = normals.as_ref().filter(|n| !n.is_empty()) {
        let limit = negative_normal_limit(normals);
        let negative = normals.iter().filter(|&&n| n < limit).count();
        for (i, &n) in normals.iter().enumerate() {
            if n < limit && slices.get(i).is_some_and(|s| s.alpha > 0.0) {
                entry_tension[i] = true;
            }
        }
        if negative > 0 {
            warnings.push(AnalysisWarning {
                count: Some(negative),
                ..warn(
                    AnalysisWarningCode::NegativeEffectiveNormal,
                    format!(
                        "{} negative effective normal force (N′ < 0) at the base.",
                        slices_text(negative, ["has", "have"])
                    ),
                )
            });
        }
    }

    // The factor the slices were solved at: Janbu's corrected factor is
    // f₀ times the one in the equations.
    let solved_fos = if slope.method() == AnalysisMethod::Janbu && slope.janbu_correction() {
        fos / janbu_correction_factor(slices)
    } else {
        fos
    };
    let low_m_alpha = slices
        .iter()
        .filter(|s| m_alpha(s, solved_fos) < M_ALPHA_WARNING_LIMIT)
        .count();
    for (i, s) in slices.iter().enumerate() {
        if s.alpha > 0.0 && m_alpha(s, solved_fos) < M_ALPHA_WARNING_LIMIT {
            entry_tension[i] = true;
        }
    }
    if low_m_alpha > 0 {
        warnings.push(AnalysisWarning {
            count: Some(low_m_alpha),
            ..warn(
                AnalysisWarningCode::LowMAlpha,
                format!(
                    "{} m_α below {} (steep base); the factor of safety may be unreliable.",
                    slices_text(low_m_alpha, ["has", "have"]),
                    js::num::to_string(M_ALPHA_WARNING_LIMIT)
                ),
            )
        });
    }
    // Not with the Morgenstern–Price warning, which already names the entry.
    let entry_count = entry_tension.iter().filter(|&&t| t).count();
    let tension = if steep_entry.is_some() {
        None
    } else {
        steep_entry_tension_message(slope, crit, entry_count)
    };
    if let Some(t) = tension {
        warnings.push(AnalysisWarning {
            count: Some(entry_count),
            ..warn(AnalysisWarningCode::SteepEntryTension, t)
        });
    }
    if let Some(m) = steep_drained_end_message(slope, crit, slices) {
        warnings.push(warn(AnalysisWarningCode::SteepDrainedEnd, m));
    }
    let named = warnings.iter().any(|w| {
        matches!(
            w.code,
            AnalysisWarningCode::FrictionalSurfaceSlide
                | AnalysisWarningCode::ShallowCohesionlessSurface
        )
    });
    if let Some(m) = (!named)
        .then(|| local_surface_message(slope, crit))
        .flatten()
    {
        warnings.push(warn(AnalysisWarningCode::LocalSurface, m));
    }
    Ok(warnings)
}

/// The depth a critical surface's base must on average stay within to count
/// as shallow (m): 1 m, or a tenth of the ground relief around the surface
/// when larger.
pub fn shallow_depth_limit(local_relief: f64) -> f64 {
    js::math::max(1.0, 0.1 * local_relief)
}

/// The ground relief around a surface: the range of the ground's height
/// over the surface's span and as far again on each side.
fn local_relief(slope: &Slope, slices: &[Slice]) -> f64 {
    let Some(g) = slope.surface_line_xy() else {
        return 0.0;
    };
    if slices.is_empty() {
        return 0.0;
    }
    let a = slices[0].x_left;
    let b = slices[slices.len() - 1].x_right;
    let w = b - a;
    let mut lo = f64::INFINITY;
    let mut hi = f64::NEG_INFINITY;
    for i in 0..g.x.len() {
        if g.x[i] < a - w || g.x[i] > b + w {
            continue;
        }
        lo = js::math::min(lo, g.y[i]);
        hi = js::math::max(hi, g.y[i]);
    }
    for s in slices {
        lo = js::math::min(lo, s.y_top);
        hi = js::math::max(hi, s.y_top);
    }
    if hi > lo {
        hi - lo
    } else {
        0.0
    }
}

/// A slice base in cohesionless soil: c′ = 0 with friction, and no undrained
/// strength of a combined analysis.
fn cohesionless(s: &Slice) -> bool {
    s.cohesion <= 0.0 && s.friction_angle > 0.0 && !(s.cohesion_undrained > 0.0)
}

/// The warning text when the critical surface, of these slices, is a
/// shallow slide mostly in cohesionless soil (see analysis_warnings), else
/// None. Its depth is the base's mean depth below the ground, weighted by
/// base length, so that a long thin surface counts with a deeper part.
/// (`materials`: the slope's table, for the base material's name.)
pub fn shallow_cohesionless_message(
    slices: &[Slice],
    materials: &[Material],
    fos: f64,
    relief: f64,
) -> Option<String> {
    let mut base = 0.0;
    let mut loose = 0.0;
    let mut mean = 0.0;
    let mut deepest = 0.0;
    let mut name: Option<&str> = None;
    for s in slices {
        let d = s.y_top - s.y_bottom;
        base += s.base_length;
        mean += d * s.base_length;
        deepest = js::math::max(deepest, d);
        if cohesionless(s) {
            loose += s.base_length;
            if name.is_none() {
                name = s
                    .base_material
                    .map(|id| materials[id.0 as usize].name.as_str());
            }
        }
    }
    if !(base > 0.0) {
        return None;
    }
    mean /= base;
    if mean >= shallow_depth_limit(relief) || loose < 0.5 * base {
        return None;
    }
    Some(format!(
        "The critical surface (F = {}) is a shallow slide, on average {} m and at most {} m below the ground, with {} % of its base in cohesionless soil{}. If the stability of the slope as a whole is sought, set a minimum slip depth, slip area or entry–exit distance (Options › Search) to analyze the deeper surfaces.",
        js::num::to_fixed(fos, 3),
        js::num::to_fixed(mean, 2),
        js::num::to_fixed(deepest, 2),
        js::num::to_string(js::math::round((100.0 * loose) / base)),
        match name {
            Some(n) => format!(" ({n})"),
            None => String::new(),
        }
    ))
}
