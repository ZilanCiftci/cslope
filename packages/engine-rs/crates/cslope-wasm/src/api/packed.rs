//! Trial surfaces between the threads of a parallel search as numbers (not
//! a port): the pool (packages/engine/src/parallel) posts a chunk of a batch
//! as one `Float64Array` instead of an object per surface.
//!
//! The layout is defined here only: `layout` names the fields once, in
//! order, for writing and for reading, and TypeScript passes the numbers on
//! unread. It names every field of `SearchPlane` without `..`, so a new
//! field does not compile until it is sent or listed as not sent.
//!
//! An evaluator gets the surface and what an earlier evaluation left on it
//! (`Part::Whole`; the evaluation keeps some of it when it ends early) and
//! answers with what the evaluation writes (`Part::Outcome`). The slices
//! are never sent. What only the search reads (`tangent_to`, the custom
//! surface) stays on the coordinator's plane.

use cslope_engine::error::{EngineError, Result};
use cslope_engine::model::slope::SearchPlane;
use cslope_engine::types::SurfaceRejection;

/// The fields of a plane that are sent.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Part {
    /// To an evaluator.
    Whole,
    /// An evaluator's answer: the coordinator's plane keeps the surface.
    Outcome,
}

/// Writes the numbers of a plane, or reads them onto one.
trait Codec {
    fn number(&mut self, v: &mut f64) -> Result<()>;
    /// Fails when fewer than `n` numbers are left to read.
    fn expect(&self, n: usize) -> Result<()>;

    fn numbers(&mut self, v: &mut [f64]) -> Result<()> {
        v.iter_mut().try_for_each(|x| self.number(x))
    }

    /// Whether the value is there (0 or 1), then the value.
    fn optional<const N: usize>(&mut self, v: &mut Option<[f64; N]>) -> Result<()> {
        let mut some = f64::from(u8::from(v.is_some()));
        self.number(&mut some)?;
        if some == 0.0 {
            *v = None;
            return Ok(());
        }
        self.numbers(v.get_or_insert([0.0; N]))
    }

    fn optional_number(&mut self, v: &mut Option<f64>) -> Result<()> {
        let mut a = v.map(|x| [x]);
        self.optional(&mut a)?;
        *v = a.map(|[x]| x);
        Ok(())
    }

    /// −1: absent, 0: false, 1: true.
    fn flag(&mut self, v: &mut Option<bool>) -> Result<()> {
        let mut n = v.map_or(-1.0, |b| f64::from(u8::from(b)));
        self.number(&mut n)?;
        *v = (n >= 0.0).then_some(n != 0.0);
        Ok(())
    }

    /// The number of rows (−1: absent), then the rows.
    fn rows<const N: usize>(&mut self, v: &mut Option<Vec<[f64; N]>>) -> Result<()> {
        let mut n = v.as_ref().map_or(-1.0, |rows| rows.len() as f64);
        self.number(&mut n)?;
        if n < 0.0 {
            *v = None;
            return Ok(());
        }
        let n = n as usize;
        self.expect(n.saturating_mul(N))?;
        let rows = v.get_or_insert_default();
        rows.resize(n, [0.0; N]);
        rows.iter_mut().try_for_each(|row| self.numbers(row))
    }

    /// −1: absent, otherwise the variant's place in `REJECTIONS`.
    fn rejection(&mut self, v: &mut Option<SurfaceRejection>) -> Result<()> {
        let mut n = v.map_or(-1.0, |r| f64::from(r as u8));
        self.number(&mut n)?;
        *v = match n {
            n if n < 0.0 => None,
            n => Some(*REJECTIONS.get(n as usize).ok_or_else(malformed)?),
        };
        Ok(())
    }
}

/// In the order of the enum (checked in the tests).
const REJECTIONS: [SurfaceRejection; 13] = [
    SurfaceRejection::NoGroundCrossing,
    SurfaceRejection::NotThroughSoil,
    SurfaceRejection::OutsideModel,
    SurfaceRejection::NoSlices,
    SurfaceRejection::TooShallow,
    SurfaceRejection::BelowMinArea,
    SurfaceRejection::ImpenetrableMaterial,
    SurfaceRejection::NoDrivingMoment,
    SurfaceRejection::Drawdown,
    SurfaceRejection::CrackDepthNotSettled,
    SurfaceRejection::EntryTooSteep,
    SurfaceRejection::ExitTooSteep,
    SurfaceRejection::NotConverged,
];

/// The numbers of one plane, in order (writing leaves the plane as it is).
fn layout(c: &mut impl Codec, plane: &mut SearchPlane, part: Part) -> Result<()> {
    let SearchPlane {
        lc,
        rc,
        cx,
        cy,
        radius,
        points,
        unchecked,
        optimised,
        fos,
        lff_array,
        converged,
        closest_pair,
        equilibrium_gap,
        crack,
        crack_from_soil,
        composite,
        below_min_size,
        rejection,
        // not sent
        slices: _,
        tangent_to: _,
        custom_plane: _,
        custom_aliases: _,
    } = plane;
    if part == Part::Whole {
        c.numbers(lc)?;
        c.numbers(rc)?;
        c.number(cx)?;
        c.number(cy)?;
        c.number(radius)?;
        c.rows(points)?;
        c.flag(unchecked)?;
        c.flag(optimised)?;
    }
    c.optional_number(fos)?;
    c.rows(lff_array)?;
    c.flag(converged)?;
    c.flag(closest_pair)?;
    c.optional_number(equilibrium_gap)?;
    c.optional(crack)?;
    c.flag(crack_from_soil)?;
    c.rows(composite)?;
    c.flag(below_min_size)?;
    c.rejection(rejection)
}

struct Writer(Vec<f64>);

impl Codec for Writer {
    fn number(&mut self, v: &mut f64) -> Result<()> {
        self.0.push(*v);
        Ok(())
    }
    fn expect(&self, _: usize) -> Result<()> {
        Ok(())
    }
}

struct Reader<'a>(&'a [f64]);

impl Codec for Reader<'_> {
    fn number(&mut self, v: &mut f64) -> Result<()> {
        let (first, rest) = self.0.split_first().ok_or_else(malformed)?;
        *v = *first;
        self.0 = rest;
        Ok(())
    }
    fn expect(&self, n: usize) -> Result<()> {
        if n > self.0.len() {
            return Err(malformed());
        }
        Ok(())
    }
}

fn malformed() -> EngineError {
    EngineError::type_error("The surfaces from another thread are incomplete or malformed.")
}

fn write(planes: &mut [SearchPlane], part: Part) -> Result<Vec<f64>> {
    let mut w = Writer(Vec::new());
    for p in planes {
        layout(&mut w, p, part)?;
    }
    Ok(w.0)
}

/// Reads exactly `planes.len()` planes; their slices are dropped.
fn read(data: &[f64], planes: &mut [SearchPlane], part: Part) -> Result<()> {
    let mut r = Reader(data);
    for p in planes {
        layout(&mut r, p, part)?;
        p.slices = None;
    }
    if r.0.is_empty() {
        Ok(())
    } else {
        Err(malformed())
    }
}

/// Surfaces for an evaluator.
pub fn pack_surfaces(planes: &mut [SearchPlane]) -> Result<Vec<f64>> {
    write(planes, Part::Whole)
}

/// The `count` surfaces of `pack_surfaces`, on the evaluator.
pub fn unpack_surfaces(data: &[f64], count: usize) -> Result<Vec<SearchPlane>> {
    // (each surface takes at least one number)
    Reader(data).expect(count)?;
    let mut planes = vec![SearchPlane::default(); count];
    read(data, &mut planes, Part::Whole)?;
    Ok(planes)
}

/// An evaluator's answer: what the evaluation wrote on the planes.
pub fn pack_outcomes(planes: &mut [SearchPlane]) -> Result<Vec<f64>> {
    write(planes, Part::Outcome)
}

/// Writes an evaluator's answer onto the coordinator's planes.
pub fn unpack_outcomes(data: &[f64], planes: &mut [SearchPlane]) -> Result<()> {
    read(data, planes, Part::Outcome)
}

#[cfg(test)]
mod tests {
    use super::*;
    use cslope_engine::model::build_slope::build_slope;
    use cslope_engine::model::canonical::to_canonical_slope_definition;
    use cslope_engine::model::search::set_entry_exit_planes;
    use cslope_engine::model::slope::AnalysisOptionsPatch;
    use cslope_engine::model::solvers::{evaluate_planes, AnalyseSlopeSteps};
    use cslope_engine::model::steps::{PlaneSteps, Step};
    use cslope_engine::types::{CustomPlaneKind, CustomPlaneRef, Slice, SlopeDefinition};
    use serde_json::{json, Value};

    /// The planes with every number (−0 apart from 0, NaN equal to NaN).
    fn text(planes: &[SearchPlane]) -> String {
        format!("{planes:?}")
    }

    /// Planes with every field absent and present in turn, no two numbers
    /// of a plane alike, and special values. Without `..`: a new field must
    /// get a value here.
    fn planes() -> Vec<SearchPlane> {
        let special = [
            -0.0,
            f64::NAN,
            f64::INFINITY,
            f64::NEG_INFINITY,
            5e-324,
            f64::MAX,
            f64::MIN_POSITIVE,
        ];
        (0..3000)
            .map(|i: usize| {
                let mut k = 0;
                let mut n = || {
                    k += 1;
                    if i.is_multiple_of(2) {
                        (1000 * i + k) as f64 + 0.1
                    } else {
                        special[(i / 2 + k) % special.len()]
                    }
                };
                let has = |bit: usize| (i / 2) >> bit & 1 == 1;
                let flag = |digit: u32| [None, Some(false), Some(true)][i / 3_usize.pow(digit) % 3];
                SearchPlane {
                    lc: [n(), n()],
                    rc: [n(), n()],
                    cx: n(),
                    cy: n(),
                    radius: n(),
                    fos: has(0).then(&mut n),
                    slices: None,
                    unchecked: flag(0),
                    lff_array: has(1).then(|| (0..i % 5).map(|_| [n(), n(), n(), n()]).collect()),
                    converged: flag(1),
                    closest_pair: flag(2),
                    equilibrium_gap: has(2).then(&mut n),
                    optimised: flag(3),
                    points: has(3).then(|| (0..i % 7).map(|_| [n(), n()]).collect()),
                    crack: has(4).then(|| [n(), n()]),
                    crack_from_soil: flag(5),
                    composite: has(5).then(|| (0..i % 4).map(|_| [n(), n()]).collect()),
                    tangent_to: None,
                    below_min_size: flag(4),
                    custom_plane: None,
                    custom_aliases: Vec::new(),
                    rejection: REJECTIONS.get(i % (REJECTIONS.len() + 1)).copied(),
                }
            })
            .collect()
    }

    #[test]
    fn surfaces_arrive_as_they_were_sent() {
        let mut sent = planes();
        let before = text(&sent);
        let data = pack_surfaces(&mut sent).unwrap();
        assert_eq!(text(&sent), before, "packing changes nothing");
        let there = unpack_surfaces(&data, sent.len()).unwrap();
        for (a, b) in sent.iter().zip(&there) {
            assert_eq!(format!("{a:?}"), format!("{b:?}"));
        }
        assert!(pack_surfaces(&mut []).unwrap().is_empty());
        assert!(unpack_surfaces(&[], 0).unwrap().is_empty());
    }

    #[test]
    fn an_answer_replaces_what_the_evaluation_writes_and_nothing_else() {
        let mut evaluated = planes();
        let data = pack_outcomes(&mut evaluated).unwrap();
        // the coordinator's planes: the same surfaces, the outcomes of
        // others, and the fields that are not sent
        let custom = CustomPlaneRef {
            kind: CustomPlaneKind::Circle,
            index: 7,
        };
        let others = planes().into_iter().rev();
        let mut own: Vec<SearchPlane> = evaluated
            .iter()
            .zip(others)
            .map(|(p, other)| SearchPlane {
                lc: p.lc,
                rc: p.rc,
                cx: p.cx,
                cy: p.cy,
                radius: p.radius,
                points: p.points.clone(),
                unchecked: p.unchecked,
                optimised: p.optimised,
                slices: Some(vec![Slice::default()]),
                tangent_to: Some(3),
                custom_plane: Some(custom),
                custom_aliases: vec![custom],
                ..other
            })
            .collect();
        unpack_outcomes(&data, &mut own).unwrap();
        for (p, e) in own.iter().zip(&evaluated) {
            let expected = SearchPlane {
                tangent_to: Some(3),
                custom_plane: Some(custom),
                custom_aliases: vec![custom],
                ..e.clone()
            };
            assert_eq!(format!("{p:?}"), format!("{expected:?}"));
        }
        unpack_outcomes(&[], &mut []).unwrap();
    }

    #[test]
    fn numbers_of_the_wrong_length_are_an_error() {
        let mut sent = planes()[..64].to_vec();
        let n = sent.len();
        let data = pack_surfaces(&mut sent).unwrap();
        let answer = pack_outcomes(&mut sent).unwrap();
        for cut in 0..data.len() {
            assert!(unpack_surfaces(&data[..cut], n).is_err(), "{cut}");
        }
        for cut in 0..answer.len() {
            assert!(unpack_outcomes(&answer[..cut], &mut sent).is_err(), "{cut}");
        }
        // one surface less or more than the coordinator's chunk
        assert!(unpack_surfaces(&data, n - 1).is_err());
        assert!(unpack_surfaces(&data, n + 1).is_err());
        assert!(unpack_surfaces(&data, usize::MAX).is_err());
        assert!(unpack_outcomes(&answer, &mut sent[1..]).is_err());
        // a length or a rejection that cannot be
        for at in 0..answer.len() {
            let mut bad = answer.clone();
            bad[at] = 1e300;
            let _ = unpack_outcomes(&bad, &mut sent); // no panic, no huge allocation
        }
        let mut unknown = pack_outcomes(&mut [SearchPlane::default()]).unwrap();
        *unknown.last_mut().unwrap() = REJECTIONS.len() as f64;
        assert!(unpack_outcomes(&unknown, &mut [SearchPlane::default()]).is_err());
    }

    #[test]
    fn every_rejection_has_its_number() {
        for (i, r) in REJECTIONS.into_iter().enumerate() {
            assert_eq!(r as usize, i);
            // a new variant does not compile here until it is in REJECTIONS
            match r {
                SurfaceRejection::NoGroundCrossing
                | SurfaceRejection::NotThroughSoil
                | SurfaceRejection::OutsideModel
                | SurfaceRejection::NoSlices
                | SurfaceRejection::TooShallow
                | SurfaceRejection::BelowMinArea
                | SurfaceRejection::ImpenetrableMaterial
                | SurfaceRejection::NoDrivingMoment
                | SurfaceRejection::Drawdown
                | SurfaceRejection::NotConverged
                | SurfaceRejection::CrackDepthNotSettled
                | SurfaceRejection::EntryTooSteep
                | SurfaceRejection::ExitTooSteep => {}
            }
        }
    }

    /// The searches of verification problems, each batch evaluated here and,
    /// as an evaluator does, on planes that crossed as numbers: the same
    /// planes. So the evaluation reads and writes nothing that is not sent.
    #[test]
    fn a_surface_evaluated_on_another_thread_is_the_one_evaluated_here() {
        let golden: Value =
            serde_json::from_str(include_str!("../../../../golden/verification.json")).unwrap();
        let problem = |id: &str| {
            let cases = golden["cases"].as_array().unwrap();
            cases.iter().find(|c| c["id"] == id).unwrap()["definition"].clone()
        };
        // circles through the clay are cut by the rock (composite surfaces)
        let on_rock = json!({
            "coordinates": [[0, 0], [0, 20], [20, 20], [40, 10], [70, 10], [70, 0]],
            "materials": [
                { "name": "Clay", "model": { "kind": "undrained", "unitWeight": 18, "undrainedShearStrength": 30 } },
                { "name": "Rock", "model": { "kind": "impenetrable", "unitWeight": 24 } },
            ],
            "materialBoundaries": [{ "coordinates": [[-1, 4], [71, 4]], "materialName": "" }],
            "regionAssignments": [
                { "point": [1, 15], "materialName": "Clay" },
                { "point": [1, 2], "materialName": "Rock" },
            ],
        });
        let runs = [
            (
                "on rock",
                on_rock,
                json!({ "method": "Bishop", "compositeSurfaces": true }),
            ),
            (
                "small ones left out, crack",
                problem("V001"),
                json!({ "method": "Janbu", "minSlipArea": 40, "minSlipDepth": 2, "tensionCrackDepth": 3 }),
            ),
            (
                "closest pairs",
                problem("V001"),
                json!({ "method": "Morgenstern-Price" }),
            ),
            (
                "non-circular",
                problem("V050b"),
                json!({
                    "method": "Morgenstern-Price",
                    "intersliceFunction": "constant",
                    "nonCircularOptimization": true,
                }),
            ),
        ];
        let mut all = Vec::new();
        for (name, def, mut options) in runs {
            options["iterations"] = 200.into();
            options["refinedIterations"] = 100.into();
            options["slices"] = 20.into();
            let mut def: SlopeDefinition = serde_json::from_value(def).unwrap();
            // a circle that leaves the model
            def.custom_search_planes = serde_json::from_value(json!([
                { "cx": 40, "cy": 60, "radius": 40 },
                { "cx": 20, "cy": 20, "radius": 500 },
            ]))
            .unwrap();
            let def = to_canonical_slope_definition(&def, None).unwrap();
            let mut slope = build_slope(&def).unwrap();
            let options: AnalysisOptionsPatch = serde_json::from_value(options).unwrap();
            slope.update_analysis_options(&options).unwrap();
            set_entry_exit_planes(&mut slope).unwrap();
            let mut steps = AnalyseSlopeSteps::new();
            while let Step::Batch(_) = steps.resume(&slope).unwrap() {
                let batch = steps.batch();
                let sent = pack_surfaces(batch).unwrap();
                let mut there = unpack_surfaces(&sent, batch.len()).unwrap();
                evaluate_planes(&slope, &mut there).unwrap();
                let answer = pack_outcomes(&mut there).unwrap();
                let mut here = batch.clone();
                evaluate_planes(&slope, &mut here).unwrap();
                here.iter_mut().for_each(|p| p.slices = None);
                unpack_outcomes(&answer, batch).unwrap();
                assert_eq!(text(batch), text(&here), "{name}");
                all.extend(here);
            }
        }
        // the problems cover what an evaluation reads and writes
        let any = |f: fn(&SearchPlane) -> bool| all.iter().any(f);
        assert!(any(|p| p.fos.is_some()));
        assert!(any(|p| p.lff_array.is_some()));
        assert!(any(|p| p.converged == Some(false)));
        assert!(any(|p| p.closest_pair == Some(true)));
        assert!(any(|p| p.equilibrium_gap.is_some()));
        assert!(any(|p| p.crack.is_some()));
        assert!(any(|p| p.composite.is_some()));
        assert!(any(|p| p.below_min_size == Some(true)));
        assert!(any(|p| p.rejection.is_some()));
        assert!(any(|p| p.points.is_some()));
        assert!(any(|p| p.optimised == Some(true)));
        assert!(any(|p| p.unchecked == Some(true)));
    }
}
