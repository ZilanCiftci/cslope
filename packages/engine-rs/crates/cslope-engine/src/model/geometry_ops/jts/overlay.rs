//! The union of linework as jsts's `UnaryUnionOp` computes it: the old
//! `OverlayOp` (geometry graph noding in floating point, split edges,
//! duplicate edges merged, `EdgeNodingValidator`), and when that throws, the
//! same overlay on a copy with its common bits removed.
//!
//! For linework the union result is every distinct split edge, in the order
//! of the overlay's edge list and with the orientation of its first
//! occurrence (`LineBuilder` collects the line edges in that order; no edge
//! of a line-only overlay is covered by an area).

use super::algorithm::{
    env_intersects_seg, js_max, js_min, Coord, Envelope, JtsError, JtsResult, LineIntersector,
};
use super::envelope_index::{has_nan, EnvelopeIndex};
use super::geomgraph::{sweep_intersections, Edge, SegmentIntersector};
use std::collections::HashSet;

/// `UnaryUnionOp.union` of line strings: their noded, merged linework.
pub fn unary_union_lines(lines: &[Vec<Coord>]) -> JtsResult<Vec<Vec<Coord>>> {
    if lines.iter().all(|l| l.is_empty()) {
        return Ok(Vec::new());
    }
    match overlay_union(lines) {
        Err(JtsError::Runtime(saved)) => match overlay_union_without_common_bits(lines) {
            Err(JtsError::Runtime(_)) => Err(JtsError::Runtime(saved)),
            other => other,
        },
        other => other,
    }
}

/// `OverlayOp.overlayOp(lines, empty, UNION)`.
fn overlay_union(lines: &[Vec<Coord>]) -> JtsResult<Vec<Vec<Coord>>> {
    // GeometryGraph.addLineString: repeated points removed, a line of
    // fewer than two points left out.
    let mut edges: Vec<Edge> = lines
        .iter()
        .map(|c| super::algorithm::remove_repeated_points(c))
        .filter(|pts| pts.len() >= 2)
        .map(Edge::new)
        .collect();
    let members: Vec<(usize, Option<usize>)> = (0..edges.len()).map(|e| (e, None)).collect();
    let mut si = SegmentIntersector::new(LineIntersector::new(None), true);
    sweep_intersections(&mut edges, &members, &mut si)?;
    let mut split: Vec<Vec<Coord>> = Vec::new();
    for e in &mut edges {
        e.split_edges(&mut split);
    }
    // insertUniqueEdges: an edge equal to an earlier one (in either
    // direction) only merges its label.
    let mut unique: Vec<Vec<Coord>> = Vec::new();
    let mut seen: HashSet<Vec<(u64, u64)>> = HashSet::new();
    for e in split {
        if seen.insert(oriented_key(&e)) {
            unique.push(e);
        }
    }
    check_noding_valid(&unique)?;
    Ok(unique)
}

/// A key equal for two coordinate arrays exactly when
/// `OrientedCoordinateArray` compares them equal: the same points forward
/// or reversed (−0 and +0 equal).
fn oriented_key(pts: &[Coord]) -> Vec<(u64, u64)> {
    let bits = |c: &Coord| ((c.x + 0.0).to_bits(), (c.y + 0.0).to_bits());
    let fwd: Vec<(u64, u64)> = pts.iter().map(bits).collect();
    let rev: Vec<(u64, u64)> = pts.iter().rev().map(bits).collect();
    let less = {
        let mut r = std::cmp::Ordering::Equal;
        for (a, b) in pts.iter().zip(pts.iter().rev()) {
            let c = a.compare(b);
            if c != std::cmp::Ordering::Equal {
                r = c;
                break;
            }
        }
        r != std::cmp::Ordering::Greater
    };
    if less {
        fwd
    } else {
        rev
    }
}

/// `EdgeNodingValidator.checkValid` (`FastNodingValidator` with a
/// `NodingIntersectionFinder`): an interior intersection, or a vertex of
/// one edge on an interior vertex of another, between any two segments not
/// adjacent in the same edge. The monotone-chain index of jsts tests every
/// pair of segments whose envelopes overlap, except pairs within one
/// monotone chain, which cannot have either kind; testing all pairs whose
/// envelopes overlap gives the same verdict.
///
/// The pairs are found through an index of the segments' envelopes (a pair
/// can only fail when the envelopes overlap), so the cost is that of the
/// overlapping pairs, not of all pairs (40 lines of 1000 vertices: 1.6
/// million pairs instead of 800 million). A sweep over the x ranges alone
/// was cubic in the number of mutually crossing lines: their n² pieces all
/// share the x range of about n others each (issue #269). A segment with a
/// NaN coordinate has no envelope and is tested against every other
/// segment, as the envelope test lets every pair with a NaN through. The
/// error names the first failing pair in the order of an all-pairs scan
/// (segments in edge order), so the message does not depend on the index.
fn check_noding_valid(edges: &[Vec<Coord>]) -> JtsResult<()> {
    let segs: Vec<(usize, usize)> = edges
        .iter()
        .enumerate()
        .flat_map(|(e, pts)| (0..pts.len() - 1).map(move |s| (e, s)))
        .collect();
    let mut li = LineIntersector::new(None);
    // Whether the segments a < b (indices into segs) fail the validator.
    let mut fails = |a: usize, b: usize| -> bool {
        let (e0, s0) = segs[a];
        let (e1, s1) = segs[b];
        let p00 = edges[e0][s0];
        let p01 = edges[e0][s0 + 1];
        let p10 = edges[e1][s1];
        let p11 = edges[e1][s1 + 1];
        if !env_intersects_seg(&p00, &p01, &p10, &p11) {
            return false;
        }
        let same = e0 == e1;
        li.compute_intersection(&p00, &p01, &p10, &p11);
        let is_interior_int = li.has_intersection() && li.is_interior_intersection();
        let is_adjacent = same && s0.abs_diff(s1) <= 1;
        let is_end00 = s0 == 0;
        let is_end01 = s0 + 2 == edges[e0].len();
        let is_end10 = s1 == 0;
        let is_end11 = s1 + 2 == edges[e1].len();
        let vertex = |p: &Coord, q: &Coord, end_p: bool, end_q: bool| !(end_p && end_q) && p == q;
        let is_interior_vertex_int = !is_adjacent
            && (vertex(&p00, &p10, is_end00, is_end10)
                || vertex(&p00, &p11, is_end00, is_end11)
                || vertex(&p01, &p10, is_end01, is_end10)
                || vertex(&p01, &p11, is_end01, is_end11));
        is_interior_int || is_interior_vertex_int
    };
    let envelopes: Vec<Envelope> = segs
        .iter()
        .map(|&(e, s)| {
            let (p, q) = (edges[e][s], edges[e][s + 1]);
            Envelope {
                minx: js_min(p.x, q.x),
                maxx: js_max(p.x, q.x),
                miny: js_min(p.y, q.y),
                maxy: js_max(p.y, q.y),
            }
        })
        .collect();
    let is_nan: Vec<bool> = envelopes.iter().map(has_nan).collect();
    let (index, nan) = EnvelopeIndex::new(envelopes);
    let mut first: Option<(usize, usize)> = None;
    let mut consider = |a: usize, b: usize, first: &mut Option<(usize, usize)>| {
        let pair = (a.min(b), a.max(b));
        if first.is_none_or(|f| pair < f) && fails(pair.0, pair.1) {
            *first = Some(pair);
        }
    };
    let mut found: Vec<usize> = Vec::new();
    for (a, &a_is_nan) in is_nan.iter().enumerate() {
        if a_is_nan {
            continue;
        }
        super::cancel::tick()?;
        found.clear();
        index.query(index.envelope(a), &mut found);
        // (any order: every overlapping pair is tested, once)
        for &b in &found {
            if b > a {
                consider(a, b, &mut first);
            }
        }
    }
    for (k, &a) in nan.iter().enumerate() {
        for b in (0..segs.len()).filter(|&b| !is_nan[b]) {
            super::cancel::tick()?;
            consider(a, b, &mut first);
        }
        for &b in &nan[k + 1..] {
            consider(a, b, &mut first);
        }
    }
    if let Some((a, b)) = first {
        let (e0, s0) = segs[a];
        let (e1, s1) = segs[b];
        let n = |v: f64| crate::js::num::to_string(v);
        let (p00, p01, p10, p11) = (
            edges[e0][s0],
            edges[e0][s0 + 1],
            edges[e1][s1],
            edges[e1][s1 + 1],
        );
        return Err(JtsError::Runtime(format!(
            "found non-noded intersection between LINESTRING ( {} {}, {} {} ) and LINESTRING ( {} {}, {} {} )",
            n(p00.x), n(p00.y), n(p01.x), n(p01.y), n(p10.x), n(p10.y), n(p11.x), n(p11.y)
        )));
    }
    Ok(())
}

/// `SnapOverlayOp.overlayOp(lines, empty, UNION)`: the overlay on the lines
/// with the common bits of all coordinates removed, and added back after.
/// (Its snapping is to the vertices of the other geometry, which is empty.)
fn overlay_union_without_common_bits(lines: &[Vec<Coord>]) -> JtsResult<Vec<Vec<Coord>>> {
    let mut cx = CommonBits::default();
    let mut cy = CommonBits::default();
    for c in lines.iter().flatten() {
        cx.add(c.x);
        cy.add(c.y);
    }
    let common = Coord::new(cx.common(), cy.common());
    let shift = |lines: &[Vec<Coord>], dx: f64, dy: f64| -> Vec<Vec<Coord>> {
        let point = |p: &Coord| Coord::new(p.x + dx, p.y + dy);
        lines
            .iter()
            .map(|l| l.iter().map(point).collect())
            .collect()
    };
    let removed = if common.x == 0.0 && common.y == 0.0 {
        lines.to_vec()
    } else {
        shift(lines, -common.x, -common.y)
    };
    let noded = overlay_union(&removed)?;
    Ok(shift(&noded, common.x, common.y))
}

/// `CommonBits`: the leading bits shared by all numbers added.
struct CommonBits {
    is_first: bool,
    bits: u64,
    sign_exp: u64,
}

impl Default for CommonBits {
    fn default() -> Self {
        CommonBits {
            is_first: true,
            bits: 0,
            sign_exp: 0,
        }
    }
}

impl CommonBits {
    fn add(&mut self, num: f64) {
        let num_bits = if num.is_nan() {
            0x7ff8_0000_0000_0000
        } else {
            num.to_bits()
        };
        if self.is_first {
            self.bits = num_bits;
            self.sign_exp = num_bits >> 52;
            self.is_first = false;
            return;
        }
        if num_bits >> 52 != self.sign_exp {
            self.bits = 0;
            return;
        }
        let count = num_common_most_sig_mantissa_bits(self.bits, num_bits);
        let n_bits = 64 - (12 + count);
        if n_bits > 0 {
            self.bits &= !((1u64 << n_bits) - 1);
        }
    }

    fn common(&self) -> f64 {
        f64::from_bits(self.bits)
    }
}

fn num_common_most_sig_mantissa_bits(a: u64, b: u64) -> u32 {
    for (count, i) in (0..=52u32).rev().enumerate() {
        if (a >> i) & 1 != (b >> i) & 1 {
            return count as u32;
        }
    }
    52
}

#[cfg(test)]
mod tests {
    use super::*;

    fn c(x: f64, y: f64) -> Coord {
        Coord::new(x, y)
    }

    #[test]
    fn crossing_lines_are_split_at_their_intersection() {
        let lines = vec![vec![c(0., 0.), c(2., 2.)], vec![c(0., 2.), c(2., 0.)]];
        let u = unary_union_lines(&lines).unwrap();
        assert_eq!(
            u,
            vec![
                vec![c(0., 0.), c(1., 1.)],
                vec![c(1., 1.), c(2., 2.)],
                vec![c(0., 2.), c(1., 1.)],
                vec![c(1., 1.), c(2., 0.)],
            ]
        );
    }

    #[test]
    fn duplicate_and_reversed_edges_are_merged() {
        let lines = vec![
            vec![c(0., 0.), c(1., 0.)],
            vec![c(1., 0.), c(0., 0.)],
            vec![c(0., 0.), c(1., 0.)],
        ];
        assert_eq!(
            unary_union_lines(&lines).unwrap(),
            vec![vec![c(0., 0.), c(1., 0.)]]
        );
    }

    /// The validator as it was: every pair of segments, in order.
    fn check_noding_valid_all_pairs(edges: &[Vec<Coord>]) -> JtsResult<()> {
        let segs: Vec<(usize, usize)> = edges
            .iter()
            .enumerate()
            .flat_map(|(e, pts)| (0..pts.len() - 1).map(move |s| (e, s)))
            .collect();
        let mut li = LineIntersector::new(None);
        for (a, &(e0, s0)) in segs.iter().enumerate() {
            let p00 = edges[e0][s0];
            let p01 = edges[e0][s0 + 1];
            for &(e1, s1) in &segs[a + 1..] {
                let p10 = edges[e1][s1];
                let p11 = edges[e1][s1 + 1];
                if !env_intersects_seg(&p00, &p01, &p10, &p11) {
                    continue;
                }
                li.compute_intersection(&p00, &p01, &p10, &p11);
                let is_interior_int = li.has_intersection() && li.is_interior_intersection();
                let is_adjacent = e0 == e1 && s0.abs_diff(s1) <= 1;
                let (end00, end01) = (s0 == 0, s0 + 2 == edges[e0].len());
                let (end10, end11) = (s1 == 0, s1 + 2 == edges[e1].len());
                let v = |p: &Coord, q: &Coord, ep: bool, eq: bool| !(ep && eq) && p == q;
                let is_interior_vertex_int = !is_adjacent
                    && (v(&p00, &p10, end00, end10)
                        || v(&p00, &p11, end00, end11)
                        || v(&p01, &p10, end01, end10)
                        || v(&p01, &p11, end01, end11));
                if is_interior_int || is_interior_vertex_int {
                    let n = crate::js::num::to_string;
                    return Err(JtsError::Runtime(format!(
                        "found non-noded intersection between LINESTRING ( {} {}, {} {} ) and LINESTRING ( {} {}, {} {} )",
                        n(p00.x), n(p00.y), n(p01.x), n(p01.y), n(p10.x), n(p10.y), n(p11.x), n(p11.y)
                    )));
                }
            }
        }
        Ok(())
    }

    #[test]
    fn noding_validator_sweep_gives_the_all_pairs_verdict_and_message() {
        let mut s: u64 = 99;
        let mut rnd = |n: u64| {
            s = s
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (s >> 33) % n
        };
        let (mut failing, mut nan) = (0, 0);
        for trial in 0..3000 {
            let n_edges = 1 + rnd(5) as usize;
            let grid = [3, 5, 9][trial % 3];
            let edges: Vec<Vec<Coord>> = (0..n_edges)
                .map(|_| {
                    let n = 2 + rnd(5) as usize;
                    (0..n)
                        .map(|_| {
                            let x = if rnd(60) == 0 {
                                f64::NAN
                            } else {
                                rnd(grid) as f64
                            };
                            c(x, rnd(grid) as f64)
                        })
                        .collect()
                })
                .collect();
            let want = check_noding_valid_all_pairs(&edges);
            let got = check_noding_valid(&edges);
            assert_eq!(got, want, "trial {trial}: {edges:?}");
            failing += want.is_err() as usize;
            nan += edges.iter().flatten().any(|p| p.x.is_nan()) as usize;
        }
        assert!(failing > 500 && failing < 2900, "{failing} failing");
        assert!(nan > 100, "{nan} with NaN");
    }

    #[test]
    fn noding_validator_scales_with_the_overlapping_pairs() {
        // 40 non-crossing lines of 1000 vertices (40 000 segments): the
        // all-pairs validator took 2.7 s (release) on this; the sweep
        // tests only the pairs overlapping in x.
        let edges: Vec<Vec<Coord>> = (0..40)
            .map(|k| {
                (0..1000)
                    .map(|i| {
                        let x = i as f64;
                        c(x, -2.0 * k as f64 + if i % 2 == 0 { 0.4 } else { -0.4 })
                    })
                    .collect()
            })
            .collect();
        let t = std::time::Instant::now();
        assert_eq!(check_noding_valid(&edges), Ok(()));
        let elapsed = t.elapsed();
        // generous: well under a second in release, a few in debug
        assert!(elapsed.as_secs_f64() < 20.0, "{elapsed:?}");
    }

    #[test]
    fn common_bits_keep_the_shared_leading_bits() {
        let mut cb = CommonBits::default();
        cb.add(-220.0);
        cb.add(-164.0);
        // both in [-256, -128): sign, exponent and the leading mantissa bit
        assert_eq!(cb.common(), -128.0 - 64.0);
        let mut cb = CommonBits::default();
        cb.add(-1.0);
        cb.add(1.0);
        assert_eq!(cb.common(), 0.0);
    }
}
