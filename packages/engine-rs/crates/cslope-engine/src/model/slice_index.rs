//! What the slices look up in the model's geometry, prepared once per model
//! (`Slope::slice_index`) instead of scanned for every slice; not a port.
//! Every answer is the plain scan's bit for bit, and an empty index
//! (`SliceIndex::default`) leaves its lookups to the plain scan.

use crate::js;
use crate::math::interpolation::is_sorted;
use crate::model::geometry_ops::Polyline;
use crate::model::slope::Slope;
use crate::types::geometry::GeometryWithMaterial;

/// Vertices from which cutting a region down to a slice's strip pays.
const MIN_CUT: usize = 24;
/// Vertices of the external boundary from which `surely_inside` pays.
const MIN_BOUNDARY: usize = 16;
/// The narrowest strip whose regions are cut down (m): well over the
/// rounding of coordinates.
const MIN_STRIP: f64 = 1e-3;
/// How far beyond a strip a vertex must lie to be left out of it (m).
const STRIP_MARGIN: f64 = 1e-6;
/// How far below a slice's base a region's highest point must lie for the
/// region to be left out (m): far over the tolerance of the clip by the base
/// (1e-12 m² on a base of at least half `MIN_STRIP`) and what the clip to the
/// strip can add (`clips_within`).
const BASE_MARGIN: f64 = 0.01;
/// How far from the ground's vertices `surely_inside` answers (m).
const VERTEX_MARGIN: f64 = 1e-5;

/// A run of a region's vertices, `from` to `to` (both included; the next run
/// starts at `to`), along which x never decreases (`up`) or never increases.
#[derive(Debug, Clone, Copy)]
struct Run {
    from: usize,
    to: usize,
    up: bool,
}

/// A region's vertices as runs; none: the region is used whole.
#[derive(Debug, Clone, Default)]
struct RegionRuns {
    /// The region's highest elevation, when `clips_within`.
    top: Option<f64>,
    runs: Vec<Run>,
    /// `rays_are_exact` of the region.
    exact: bool,
}

#[derive(Debug, Clone, Default)]
pub struct SliceIndex {
    /// By `Slope::material_geometries`.
    regions: Vec<RegionRuns>,
    /// Whether the ground's x never decrease (and it is long enough for a
    /// bisection to pay).
    pub ground_sorted: bool,
    /// The elevation above which everything below the ground is inside the
    /// external boundary, for a boundary of that kind (`solid_above`).
    solid_above: Option<f64>,
}

impl SliceIndex {
    pub fn new(slope: &Slope) -> Self {
        SliceIndex {
            regions: slope.material_geometries().iter().map(runs_of).collect(),
            ground_sorted: slope.surface_line_xy().is_some_and(|s| is_sorted(&s.x)),
            solid_above: solid_above(slope),
        }
    }

    /// Whether (x, y) is inside the external boundary for certain, without
    /// the boundary's ray casting (false: ask it). `ground`: the slope's
    /// surface line.
    ///
    /// Not at a vertex of the ground or next to one: a point on a vertical
    /// face is inside or outside as the ray casting rounds it.
    pub fn surely_inside(&self, ground: &Polyline, x: f64, y: f64) -> bool {
        if !self.solid_above.is_some_and(|floor| y > floor) {
            return false;
        }
        // The ground vertices on both sides of x: between them the ground is
        // not below the lower one.
        let k = ground.x.partition_point(|&p| p < x);
        k > 0
            && k < ground.x.len()
            && ground.x[k - 1] + VERTEX_MARGIN < x
            && x < ground.x[k] - VERTEX_MARGIN
            && y < ground.y[k - 1]
            && y < ground.y[k]
    }

    /// Whether region `k` has no part in a slice from x0 to x1 whose base is
    /// nowhere below `base` (false: clip it).
    pub fn wholly_below(&self, k: usize, x0: f64, x1: f64, base: f64) -> bool {
        x1 - x0 >= MIN_STRIP
            && (self.regions.get(k).and_then(|r| r.top)).is_some_and(|top| top < base - BASE_MARGIN)
    }

    /// The vertices of region `k` that matter to the strip from x0 to x1:
    /// without those beyond the strip whose two neighbours lie beyond the
    /// same side. The clip to the strip has the same vertices in the same
    /// order. None: use the region itself.
    pub fn cut<'a>(
        &self,
        k: usize,
        region: &GeometryWithMaterial,
        x0: f64,
        x1: f64,
        out: &'a mut (Vec<f64>, Vec<f64>),
    ) -> Option<(&'a [f64], &'a [f64])> {
        let runs = &self.regions.get(k)?.runs;
        let last = runs.last()?.to;
        if x1 - x0 < MIN_STRIP {
            return None;
        }
        let (lo, hi) = (x0 - STRIP_MARGIN, x1 + STRIP_MARGIN);
        let (px, py) = (&region.px, &region.py);
        let (out_x, out_y) = (&mut out.0, &mut out.1);
        out_x.clear();
        out_y.clear();
        for &Run { from, to, up } in runs {
            let xs = &px[from..=to];
            // xs[a..b] are the run's vertices in the strip
            let (a, b) = if up {
                (
                    xs.partition_point(|&x| x < lo),
                    xs.partition_point(|&x| x <= hi),
                )
            } else {
                (
                    xs.partition_point(|&x| x > hi),
                    xs.partition_point(|&x| x >= lo),
                )
            };
            // The run's first vertex, then the strip's with one neighbour on
            // each side; the run's last vertex comes with the next run.
            out_x.push(px[from]);
            out_y.push(py[from]);
            let first = from + a.saturating_sub(1).max(1);
            let end = (from + b + 1).min(to);
            if first < end {
                out_x.extend_from_slice(&px[first..end]);
                out_y.extend_from_slice(&py[first..end]);
            }
        }
        out_x.push(px[last]);
        out_y.push(py[last]);
        Some((out_x, out_y))
    }

    /// `cut`, where a ray cast from the middle of the strip to the right
    /// also crosses the vertices kept as often as the region, up to an even
    /// number: the ray casting puts a point there inside both or neither.
    pub fn cut_for_point<'a>(
        &self,
        k: usize,
        region: &GeometryWithMaterial,
        x0: f64,
        x1: f64,
        out: &'a mut (Vec<f64>, Vec<f64>),
    ) -> Option<(&'a [f64], &'a [f64])> {
        if self.regions.get(k)?.exact {
            self.cut(k, region, x0, x1, out)
        } else {
            None
        }
    }
}

/// Whether the ray casting of `is_point_in_polygon` finds every crossing
/// with an edge between the edge's ends (to a fraction of a mm). It divides
/// by the edge's height plus 1e-15, which throws the crossing with an edge
/// level to about 1e-15 m anywhere. An exactly level edge is never crossed.
fn rays_are_exact(px: &[f64], py: &[f64]) -> bool {
    let n = px.len();
    py.len() == n
        && (0..n).all(|i| {
            let j = if i + 1 == n { 0 } else { i + 1 };
            let (dx, dy) = ((px[j] - px[i]).abs(), (py[j] - py[i]).abs());
            dx.is_finite() && (dy == 0.0 || (dy > 1e-12 && dy > 1e-8 * dx))
        })
}

/// Whether the clip of a region to a strip stays within the region's
/// elevations (to a fraction of `BASE_MARGIN`). A vertex up to 1e-12 m
/// outside the strip counts as in it, and the crossing with an edge vertical
/// but for rounding is then extended far up or down the edge's line: a sliver
/// of 1e-13 m² above the region, which counts in the weight.
fn clips_within(px: &[f64], py: &[f64]) -> bool {
    let n = px.len();
    py.len() == n
        && (0..n).all(|i| {
            let j = if i + 1 == n { 0 } else { i + 1 };
            let (dx, dy) = ((px[j] - px[i]).abs(), (py[j] - py[i]).abs());
            dx == 0.0 || (dx > 1e-6 && dy < 1e3)
        })
}

fn runs_of(region: &GeometryWithMaterial) -> RegionRuns {
    let (px, py) = (&region.px, &region.py);
    let n = px.len();
    let top = region.y_max.filter(|_| clips_within(px, py));
    let mut runs = Vec::new();
    if n < MIN_CUT || py.len() != n || !px.iter().all(|x| x.is_finite()) {
        return RegionRuns {
            top,
            ..RegionRuns::default()
        };
    }
    let mut from = 0;
    while from + 1 < n {
        let up = px[from + 1] >= px[from];
        let mut to = from + 1;
        while to + 1 < n
            && (if up {
                px[to + 1] >= px[to]
            } else {
                px[to + 1] <= px[to]
            })
        {
            to += 1;
        }
        runs.push(Run { from, to, up });
        from = to;
    }
    RegionRuns {
        top,
        runs,
        exact: rays_are_exact(px, py),
    }
}

/// The highest elevation of the external boundary's floor, when the boundary
/// is the ground (x never decreasing) and, below it, a chain of any shape
/// between two vertical sides down from the ends of the ground, each side
/// under its own end (in an outline whose two lowest corners are swapped the
/// sides cross, and points under the ground may lie outside).
///
/// A ray to the right from a point between the sides, above the floor and
/// below the ground at x then crosses the boundary an odd number of times:
/// the boundary runs from above the point, right of it, to the floor.
fn solid_above(slope: &Slope) -> Option<f64> {
    let ground = slope.surface_line_xy()?;
    let (bx, by) = slope.external_boundary_xy();
    let m = ground.x.len();
    // (the boundary may repeat its first vertex at its end)
    let closed = bx.len() > 1 && bx[0] == bx[bx.len() - 1] && by[0] == by[by.len() - 1];
    let n = bx.len() - usize::from(closed);
    if n < MIN_BOUNDARY
        || m < 2
        || n < m + 2
        || ground.y.len() != m
        || !ground.x.windows(2).all(|w| w[0] <= w[1])
        || !rays_are_exact(bx, by)
    {
        return None;
    }
    let (left, right) = (ground.x[0], ground.x[m - 1]);
    // The ground as a run of the boundary, in either direction, and the rest,
    // with the sides it must start and end at.
    let same = |k: usize, i: usize| bx[k % n] == ground.x[i] && by[k % n] == ground.y[i];
    let (rest, first, last): (Vec<usize>, f64, f64) = (0..n).find_map(|k| {
        if (0..m).all(|i| same(k + i, i)) {
            Some(((m..n).map(|i| (k + i) % n).collect(), right, left))
        } else if (0..m).all(|i| same(k + n - i, i)) {
            Some(((1..=n - m).map(|i| (k + i) % n).collect(), left, right))
        } else {
            None
        }
    })?;
    if bx[rest[0]] != first || bx[rest[rest.len() - 1]] != last {
        return None;
    }
    // Vertices on the way down a side (where layers meet it) are no floor:
    // only the last one of each side is.
    let from = rest.iter().take_while(|&&k| bx[k] == first).count() - 1;
    let to = rest.len() - rest.iter().rev().take_while(|&&k| bx[k] == last).count();
    let floor = rest.get(from..=to)?;
    floor
        .iter()
        .map(|&k| by[k])
        .reduce(js::math::max)
        .filter(|y| y.is_finite())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::ctx::RunCtx;
    use crate::math::interpolation::{get_y_at_x, get_y_at_x_in};
    use crate::math::polygon::{clip_polygon_vertical, is_point_in_polygon};
    use crate::model::build_slope::build_slope;
    use crate::model::canonical::to_canonical_slope_definition;
    use crate::model::geometry_ops::{polyline_y_from, polyline_y_from_in, Side};
    use crate::model::property_helpers::{rng, uniform, Rng};
    use crate::model::slope::Pt;
    use crate::model::solvers::analyse_slope;
    use serde_json::{json, Value};
    use std::sync::OnceLock;

    fn pick(r: &mut Rng, n: usize) -> usize {
        (r.next() * n as f64) as usize
    }

    /// Eastings and elevations of the models: local and real-world ones.
    const ORIGINS: [Pt; 4] = [
        [0.0, 0.0],
        [0.0, 0.0],
        [6_581_000.25, 12.5],
        [-900.0, 1850.0],
    ];

    /// A ground of n vertices falling to the right, x never decreasing:
    /// vertical and nearly vertical faces, repeated and collinear points,
    /// level stretches and, in one ground of four, some level but for
    /// rounding.
    fn ground(r: &mut Rng, n: usize) -> Vec<Pt> {
        let [mut x, mut y] = ORIGINS[pick(r, ORIGINS.len())];
        let mut points = vec![[x, y]];
        let kinds = if r.next() < 0.25 { 9 } else { 8 };
        while points.len() < n {
            match pick(r, kinds) {
                0 => y += uniform(r, -2.5, 1.5),
                1 => {}
                2 => x += (1 + pick(r, 3)) as f64,
                3 => {
                    x += 1e-7 * r.next();
                    y -= r.next();
                }
                4 => {
                    // the middle of a straight run
                    let next = [x + 1.0, y - 0.5];
                    points.push([x + 0.5, y - 0.25]);
                    [x, y] = next;
                }
                8 => {
                    x += r.next();
                    y = f64::from_bits(y.to_bits() + 1);
                }
                _ => {
                    x += 2.0 * r.next();
                    y += uniform(r, -0.6, 0.4);
                }
            }
            points.push([x, y]);
        }
        points.push([x + 1.0, y]);
        points
    }

    /// An x at a vertex, a hair beside one, or anywhere on the line.
    fn probe(r: &mut Rng, px: &[f64]) -> f64 {
        let v = px[pick(r, px.len())];
        match pick(r, 6) {
            0 | 1 => v,
            2 => v + uniform(r, -1e-9, 1e-9),
            3 => v + uniform(r, -3e-5, 3e-5),
            4 => px[0] - 0.1,
            _ => uniform(r, px[0], px[px.len() - 1]),
        }
    }

    #[test]
    fn a_line_is_read_by_bisection_as_by_the_scan() {
        let mut r = rng(1.0);
        for _ in 0..400 {
            let n = 16 + pick(&mut r, 40);
            let (px, py): (Vec<f64>, Vec<f64>) =
                ground(&mut r, n).iter().map(|p| (p[0], p[1])).unzip();
            assert!(is_sorted(&px));
            for _ in 0..30 {
                let x = probe(&mut r, &px);
                let same = |a: f64, b: f64| assert_eq!(a.to_bits(), b.to_bits(), "{x} on {px:?}");
                same(get_y_at_x(&px, &py, x), get_y_at_x_in(&px, &py, x, true));
                for side in [Side::Left, Side::Right] {
                    same(
                        polyline_y_from(&px, &py, x, side),
                        polyline_y_from_in(&px, &py, x, side, true),
                    );
                }
            }
        }
        // an overhang, a line of few points and one with a NaN are scanned
        let long: Vec<f64> = (0..20).map(f64::from).collect();
        assert!(is_sorted(&long) && !is_sorted(&long[..10]));
        for bad in [3.0, f64::NAN] {
            let mut px = long.clone();
            px[8] = bad;
            assert!(!is_sorted(&px));
        }
    }

    /// A slope with an empty index: its lookups by the plain scan.
    fn scanned(slope: &Slope) -> Slope {
        let mut s = slope.clone();
        s.slice_index = OnceLock::from(SliceIndex::default());
        s
    }

    fn assert_same_inside(s: &Slope, x: f64, y: f64) -> bool {
        let (bx, by) = s.external_boundary_xy();
        assert_eq!(
            s.is_inside_external_boundary(x, y),
            is_point_in_polygon(x, y, bx, by),
            "({x:?}, {y:?}) in {bx:?} {by:?}"
        );
        s.slice_index()
            .surely_inside(s.surface_line_xy().unwrap(), x, y)
    }

    /// A model of `ground` with a floor (level or with corners, or its ends
    /// higher than the rest), layers of many points unless its ends are
    /// raised, given from any vertex in either direction.
    fn model(r: &mut Rng, ground: &[Pt], options: Value) -> (Value, Option<Slope>) {
        let (a, b) = (ground[0], ground[ground.len() - 1]);
        let low = ground.iter().fold(f64::MAX, |m, p| js::math::min(m, p[1]));
        let floor = low - uniform(r, 1.0, 8.0);
        let mut ring = ground.to_vec();
        if r.next() < 0.4 {
            ring.push([b[0], (b[1] + floor) / 2.0]);
        }
        let raised = r.next() < 0.2;
        let mut end = || match raised {
            true => floor + 0.8 * (low - floor) * r.next(),
            false => floor,
        };
        let (at_a, at_b) = (end(), end());
        ring.push([b[0], at_b]);
        for i in (1..=pick(r, 5)).rev() {
            let up = 0.8 * (low - floor) * r.next();
            ring.push([a[0] + (b[0] - a[0]) * i as f64 / 6.0, floor + up]);
        }
        ring.push([a[0], at_a]);
        if r.next() < 0.3 {
            ring.reverse();
        }
        let k = pick(r, ring.len());
        ring.rotate_left(k);
        let layers: Vec<Value> = (0..if raised { 0 } else { pick(r, 3) })
            .map(|i| {
                let y = low - (low - floor) * (i as f64 + 0.4) / 3.0;
                let m = 2 + pick(r, 40);
                let level = r.next() < 0.3;
                let points: Vec<Pt> = (0..m)
                    .map(|j| {
                        let x = a[0] + (b[0] - a[0]) * j as f64 / (m - 1) as f64;
                        [
                            x,
                            if level {
                                y
                            } else {
                                y + uniform(r, -0.1, 0.1) * (low - floor)
                            },
                        ]
                    })
                    .collect();
                json!({ "materialName": format!("M{}", i + 1), "coordinates": points })
            })
            .collect();
        let materials: Vec<Value> = [(4, 27), (0, 30), (12, 21)]
            .iter()
            .enumerate()
            .map(|(i, (c, phi))| {
                json!({ "name": format!("M{i}"), "model": {
                    "kind": "mohr-coulomb", "unitWeight": 18 + i, "unitWeightSat": 20 + i, "cohesion": c, "frictionAngle": phi } })
            })
            .collect();
        let mut def =
            json!({ "coordinates": ring, "materials": materials, "materialBoundaries": layers });
        for (k, v) in options.as_object().unwrap() {
            def[k] = v.clone();
        }
        let slope = built(&def);
        (def, slope)
    }

    /// (None: random layers that cross the ground may give no model.)
    fn built(def: &Value) -> Option<Slope> {
        let def = serde_json::from_value(def.clone()).unwrap();
        build_slope(&to_canonical_slope_definition(&def, None).unwrap()).ok()
    }

    #[test]
    fn a_point_is_inside_the_boundary_as_by_ray_casting() {
        let mut r = rng(2.0);
        let (mut sure, mut models) = (0, 0);
        for _ in 0..400 {
            let n = 16 + pick(&mut r, 40);
            let g = ground(&mut r, n);
            let (_, Some(s)) = model(&mut r, &g, json!({ "orientation": "ltr" })) else {
                continue;
            };
            models += 1;
            let (bx, by) = s.external_boundary_xy();
            let gx: Vec<f64> = g.iter().map(|p| p[0]).collect();
            let low = js::math::min_of(by);
            for _ in 0..40 {
                let x = probe(&mut r, &gx);
                let k = pick(&mut r, bx.len() - 1);
                let y = match pick(&mut r, 5) {
                    0 => by[k],
                    1 => by[k] + uniform(&mut r, -2e-6, 2e-6),
                    2 => polyline_y_from(bx, by, x, Side::Left) - 1e-6,
                    3 => low + 1e-6,
                    _ => uniform(&mut r, low - 1.0, g[0][1] + 1.0),
                };
                sure += usize::from(assert_same_inside(&s, x, y));
                // the vertices and the middles of the edges
                assert_same_inside(&s, bx[k], by[k]);
                let mid = |v: &[f64]| (v[k] + v[k + 1]) / 2.0;
                assert_same_inside(&s, mid(bx), mid(by));
                assert_same_inside(&s, mid(bx), mid(by) - 1e-6);
            }
        }
        assert!(models > 300 && sure > 1000, "{models} models, {sure} sure");
    }

    #[test]
    fn a_region_cut_to_a_strip_has_the_same_clip_and_holds_the_same_points() {
        let mut r = rng(3.0);
        let (mut cuts, mut out) = (0, Default::default());
        let shifted = |v: &[f64], s: f64| v.iter().map(|x| x - s).collect::<Vec<_>>();
        for _ in 0..300 {
            let g = ground(&mut r, 40);
            let (_, Some(s)) = model(&mut r, &g, json!({ "orientation": "ltr" })) else {
                continue;
            };
            for (k, region) in s.material_geometries().iter().enumerate() {
                for _ in 0..15 {
                    let x0 = probe(&mut r, &region.px);
                    let x1 = if r.next() < 0.5 {
                        x0 + uniform(&mut r, 0.001, 1.0)
                    } else {
                        probe(&mut r, &region.px)
                    };
                    let index = s.slice_index();
                    let Some((px, py)) = index.cut(k, region, x0, x1, &mut out) else {
                        continue;
                    };
                    cuts += 1;
                    assert_eq!(
                        clip_polygon_vertical(px, py, x0, x1),
                        clip_polygon_vertical(&region.px, &region.py, x0, x1),
                        "{x0:?} to {x1:?} of {region:?}"
                    );
                    let Some((px, py)) = index.cut_for_point(k, region, x0, x1, &mut out) else {
                        continue;
                    };
                    // (in coordinates of the point, as create_slice asks)
                    let x = (x0 + x1) / 2.0;
                    let y = region.py[pick(&mut r, region.py.len())];
                    let inside = |px: &[f64], py: &[f64], lift: f64| {
                        is_point_in_polygon(0.0, lift, &shifted(px, x), &shifted(py, y))
                    };
                    for lift in [1e-6, -1e-6, 0.0, 0.3, -0.3] {
                        assert_eq!(
                            inside(px, py, lift),
                            inside(&region.px, &region.py, lift),
                            "{lift} from ({x:?}, {y:?}) in {region:?}"
                        );
                    }
                }
            }
        }
        assert!(cuts > 3000, "{cuts} strips");
    }

    /// An edge level but for rounding sends the ray casting's crossing
    /// anywhere: such regions and boundaries are left to it.
    #[test]
    fn a_ring_with_an_edge_level_but_for_rounding_is_not_exact() {
        let square = |y: f64| rays_are_exact(&[0.0, 9.0, 9.0, 0.0], &[y, 0.0, 5.0, 5.0]);
        assert!(square(0.0) && square(1e-3));
        assert!(!square(1e-15) && !square(-1e-15) && !square(1e-9));
        assert!(!square(f64::NAN));
    }

    /// Every surface of an analysis, slices included; without `index` its
    /// lookups are by the plain scan.
    fn planes(s: &Slope, options: &Value, index: bool) -> String {
        let mut s = s.clone();
        s.update_analysis_options(&serde_json::from_value(options.clone()).unwrap())
            .unwrap();
        if !index {
            // (now: new options drop the index)
            s = scanned(&s);
        }
        let f = analyse_slope(&mut s, &mut RunCtx::default()).map_err(|e| e.message);
        assert_eq!(
            index,
            !s.slice_index().regions.is_empty(),
            "as it was asked"
        );
        format!("{f:?} {:?}", s.search())
    }

    /// A ground of 20 points and more with a wall at x = 10, from y = 6 down
    /// to 2, its face with a point halfway up.
    fn wall() -> Vec<Pt> {
        let mut g: Vec<Pt> = (0..10).map(|i| [i as f64, 6.0]).collect();
        g.extend([[10.0, 6.0], [10.0, 4.0], [10.0, 2.0]]);
        g.extend((1..=10).map(|i| [10.0 + i as f64, 2.0 - 0.1 * i as f64]));
        g
    }

    /// The ground mirrored, for a slope that slides to the left.
    fn mirrored(points: &[Pt]) -> Vec<Pt> {
        points.iter().rev().map(|p| [20.0 - p[0], p[1]]).collect()
    }

    /// Found by a review of the index: a point on a vertical face was taken
    /// as inside the model from the ground on its lower side, and a surface
    /// through the foot of the wall was analysed (F 1.60) that the ray
    /// casting puts outside (F 1.62 on another surface).
    #[test]
    fn a_surface_through_the_foot_of_a_wall_is_judged_as_by_ray_casting() {
        let foot: [&[Pt]; 5] = [
            &[[2.0, 6.0], [6.0, 3.0], [10.0, 2.0], [14.0, 1.6]],
            &[[2.0, 6.0], [6.0, 3.0], [10.0, 1.999], [14.0, 1.6]],
            &[[2.0, 6.0], [6.0, 3.0], [10.0, 3.0]],
            &[[2.0, 6.0], [6.0, 1.0], [10.0, 0.0], [15.0, 1.5]],
            &[[2.0, 6.0], [10.0, 2.0]],
        ];
        for rtl in [false, true] {
            let side = |p: &[Pt]| if rtl { mirrored(p) } else { p.to_vec() };
            let mut ring = side(&wall());
            ring.extend([[20.0, -5.0], [0.0, -5.0]]);
            let surfaces: Vec<Value> = foot.iter().map(|p| json!({ "points": side(p) })).collect();
            let s = built(&json!({
                "coordinates": ring,
                "materials": [{ "name": "A", "model": { "kind": "mohr-coulomb", "unitWeight": 19, "cohesion": 5, "frictionAngle": 28 } }],
                "customSurfaces": surfaces,
                "customPlanesOnly": true,
                "orientation": if rtl { "rtl" } else { "ltr" },
            }))
            .unwrap();
            assert!(s.slice_index().solid_above.is_some() && s.slice_index().ground_sorted);
            // on the face, at its points and between them, and next to it
            for x in [10.0, 10.0 - 1e-6, 10.0 + 1e-6, 9.9, 10.1] {
                for y in [6.0, 5.0, 4.0, 3.0, 2.0 + 1e-6, 2.0, 2.0 - 1e-6, 1.9] {
                    assert_same_inside(&s, x, y);
                }
            }
            for y in [3.0, 2.0 + 1e-6] {
                assert!(!s.is_inside_external_boundary(10.0, y), "on the face");
            }
            for method in ["Bishop", "Janbu", "Morgenstern-Price"] {
                let options = json!({ "method": method });
                let with = planes(&s, &options, true);
                assert_eq!(with, planes(&s, &options, false), "{method}, rtl {rtl}");
                assert!(with.starts_with("Ok(Some("), "{with}");
            }
        }
    }

    /// Found by a review of the index: with the two lowest corners swapped
    /// the outline crosses itself, and points under the ground that lie
    /// outside it were taken as inside (F 1.4584 instead of 1.4597).
    #[test]
    fn an_outline_that_crosses_itself_is_judged_by_ray_casting() {
        let ground: Vec<Pt> = (0..8)
            .map(|i| [1.5 * i as f64, 10.0])
            .chain((0..9).map(|i| [12.0 + 1.5 * i as f64, 9.0 - i as f64]))
            .chain((0..4).map(|i| [26.0 + 2.0 * i as f64, 1.0]))
            .collect();
        for swapped in [false, true] {
            for reversed in [false, true] {
                let mut corners = [[32.0, -5.0], [0.0, -5.0]];
                if swapped {
                    corners.reverse();
                }
                let mut ring = ground.clone();
                ring.extend(corners);
                if reversed {
                    ring.reverse();
                }
                let s = built(&json!({
                    "coordinates": ring,
                    "materials": [{ "name": "A", "model": { "kind": "undrained", "unitWeight": 19, "undrainedShearStrength": 30 } }],
                }))
                .unwrap();
                assert_eq!(s.slice_index().solid_above.is_none(), swapped);
                for i in 0..=32 {
                    for j in -11..=20 {
                        assert_same_inside(&s, i as f64, 0.5 * j as f64);
                    }
                }
                let options = json!({ "method": "Bishop", "slices": 20 });
                let with = planes(&s, &options, true);
                assert!(with.starts_with("Ok(Some("), "{with:.80}");
                assert!(
                    with == planes(&s, &options, false),
                    "swapped {swapped}, reversed {reversed}"
                );
            }
        }
    }

    /// The ray casting misplaces its crossing with an edge level but for
    /// rounding, and its answer stands.
    #[test]
    fn a_boundary_with_an_edge_level_but_for_rounding_is_judged_by_ray_casting() {
        let above = f64::from_bits(5.0_f64.to_bits() + 1);
        let mut outside = 0;
        for reversed in [false, true] {
            let mut ring: Vec<Pt> = (0..9).map(|i| [i as f64, 6.0]).collect();
            ring.extend([[9.0, above], [10.0, 5.0]]);
            ring.extend((11..=20).map(|i| [i as f64, 5.0 - 0.3 * (i - 10) as f64]));
            ring.extend([[20.0, -5.0], [0.0, -5.0]]);
            if reversed {
                ring.reverse();
            }
            let s = built(&json!({
                "coordinates": ring,
                "materials": [{ "name": "A", "model": { "kind": "undrained", "unitWeight": 19, "undrainedShearStrength": 30 } }],
                "orientation": "ltr",
            }))
            .unwrap();
            for i in 1..32 {
                let x = 0.25 * i as f64;
                assert_same_inside(&s, x, 5.0);
                outside += usize::from(!s.is_inside_external_boundary(x, 5.0));
            }
        }
        assert!(outside > 0, "the ray casting answers as if exact");
    }

    /// Found by random models: a layer below the slices with an edge vertical
    /// but for rounding adds a sliver above itself to their weight (F differs
    /// in the 11th digit without it).
    #[test]
    fn a_layer_with_an_edge_vertical_but_for_rounding_is_clipped() {
        let wall = [
            [1.8571895413598407, -0.2470315175648946],
            [1.8571895413590487, 0.041526846227362246],
            [1.2547853623486074, -0.17463038144222187],
            [1.2547853623483167, 0.04119781816792147],
            [1.254785362347556, 0.08854137683103178],
            [0.18320559357627558, -0.15163106383892203],
        ];
        let layer: Vec<Pt> = wall.iter().rev().map(|p| [p[0], p[1] - 0.3]).collect();
        for exact in [false, true] {
            // (exact: the two vertical faces without the rounding)
            let at = |p: &Pt| match exact {
                true => [js::math::round(p[0] * 1e6) / 1e6, p[1]],
                false => *p,
            };
            let mut ring: Vec<Pt> = vec![[5.75, -5.36], [5.75, -0.2470315175648946]];
            ring.extend(wall.iter().map(at));
            ring.extend([[0.0, -0.151631063838922], [0.0, -5.36]]);
            let mut line: Vec<Pt> = vec![[0.0, -0.45163106383892204]];
            line.extend(layer.iter().map(at));
            line.push([5.75, -0.5470315175648945]);
            let s = built(&json!({
                "coordinates": ring,
                "materials": [
                    { "name": "A", "model": { "kind": "mohr-coulomb", "unitWeight": 20, "cohesion": 11, "frictionAngle": 24 } },
                    { "name": "B", "model": { "kind": "mohr-coulomb", "unitWeight": 17, "cohesion": 9, "frictionAngle": 17 } },
                ],
                "materialBoundaries": [{ "coordinates": line, "materialName": "B" }],
            }))
            .unwrap();
            let tops = s.slice_index().regions.iter().filter(|r| r.top.is_some());
            assert_eq!(tops.count(), if exact { 2 } else { 0 });
            let options = json!({ "method": "Janbu", "iterations": 50, "refinedIterations": 24, "slices": 38 });
            let with = planes(&s, &options, true);
            assert!(with.starts_with("Ok(Some("), "{with:.80}");
            assert!(with == planes(&s, &options, false), "exact {exact}");
        }
    }

    /// The base of a wide slice of a circle sags below its ends: a layer that
    /// reaches into the sag only is part of the slice, and its base material.
    /// (The slices also end where the surface meets a layer.)
    #[test]
    fn a_layer_in_the_sag_of_a_wide_slice_counts() {
        let (cx, cy, radius) = (24.0, 22.0, 24.5);
        for top in [-2.45, -2.4, -2.3, -2.2, -2.0] {
            let s = built(&json!({
                "coordinates": [[0, -10], [0, 10], [15, 10], [35, 0], [55, 0], [55, -10]],
                "materials": [
                    { "name": "A", "model": { "kind": "mohr-coulomb", "unitWeight": 19, "cohesion": 5, "frictionAngle": 28 } },
                    { "name": "B", "model": { "kind": "undrained", "unitWeight": 16, "undrainedShearStrength": 12 } },
                ],
                "materialBoundaries": [{ "coordinates": [[0, top], [55, top]], "materialName": "B" }],
                "customSearchPlanes": [{ "cx": cx, "cy": cy, "radius": radius }],
                "customPlanesOnly": true,
                "orientation": "ltr",
            }))
            .unwrap();
            assert!(s.slice_index().regions.iter().all(|r| r.top.is_some()));
            for slices in [5, 6, 9, 10, 25, 50] {
                let options = json!({ "method": "Bishop", "slices": slices });
                let with = planes(&s, &options, true);
                assert!(with.starts_with("Ok(Some("), "{with:.80}");
                let f = |p: &str| p[..30].to_string();
                let scan = planes(&s, &options, false);
                assert!(
                    with == scan,
                    "top {top}, {slices} slices: {} {}",
                    f(&with),
                    f(&scan)
                );
            }
        }
    }

    /// Whole analyses, of the search's circles and of custom surfaces with
    /// vertices on the ground's, in both sliding directions.
    #[test]
    fn an_analysis_with_the_index_has_the_planes_of_one_without() {
        let mut r = rng(4.0);
        let (mut analysed, mut solid) = (0, 0);
        for i in 0..30 {
            let n = 18 + pick(&mut r, 30);
            let mut g = ground(&mut r, n);
            for (k, p) in g.iter_mut().enumerate() {
                p[1] -= 0.25 * k as f64; // a slope to slide on
            }
            if i % 6 == 0 {
                // an overhang: the ground's x decrease
                let k = 5 + pick(&mut r, 8);
                let [x, y] = g[k];
                g.splice(k + 1..k + 1, [[x - 0.05, y - 0.4], [x, y - 0.8]]);
            }
            let custom: Vec<Value> = (0..6)
                .map(|_| {
                    let (a, b) = (pick(&mut r, 6), n - 1 - pick(&mut r, 6));
                    let k = a + 1 + pick(&mut r, b - a - 1);
                    let depth = [0.0, 1e-3, 1.0][pick(&mut r, 3)];
                    json!({ "points": [g[a], [g[k][0], g[k][1] - depth], g[b]] })
                })
                .collect();
            let (a, b) = (g[0], g[g.len() - 1]);
            let mut options = json!({
                "customSurfaces": custom,
                "waterTable": { "mode": "custom", "value": [[a[0], a[1] - 3.0], [b[0], b[1] - 0.5]] },
                "orientation": "ltr",
            });
            if i % 2 == 1 {
                options.as_object_mut().unwrap().remove("waterTable");
            }
            let (def, Some(s)) = model(&mut r, &g, options) else {
                continue;
            };
            let search = json!({
                "method": if i % 2 == 0 { "Bishop" } else { "Morgenstern-Price" },
                "iterations": 20, "refinedIterations": 10, "slices": 12,
                "compositeSurfaces": i % 3 == 0,
            });
            // The same model sliding to the left.
            let (lo, hi) = (a[0], b[0]);
            let flip = |v: &Value| -> Value {
                let p: Vec<Pt> = serde_json::from_value(v.clone()).unwrap();
                json!(p
                    .iter()
                    .rev()
                    .map(|p| [lo + hi - p[0], p[1]])
                    .collect::<Vec<Pt>>())
            };
            let mut left = def.clone();
            left["orientation"] = json!("rtl");
            left["coordinates"] = flip(&def["coordinates"]);
            for (list, key) in [
                ("materialBoundaries", "coordinates"),
                ("customSurfaces", "points"),
            ] {
                for v in left[list].as_array_mut().unwrap() {
                    v[key] = flip(&v[key]);
                }
            }
            if let Some(w) = def.get("waterTable") {
                left["waterTable"]["value"] = flip(&w["value"]);
            }
            for s in [Some(s), built(&left)].into_iter().flatten() {
                solid += usize::from(s.slice_index().solid_above.is_some());
                let with = planes(&s, &search, true);
                assert!(with == planes(&s, &search, false), "{def}");
                analysed += usize::from(with.starts_with("Ok(Some("));
            }
        }
        assert!(
            analysed > 40 && solid > 20,
            "{analysed} analysed, {solid} solid"
        );
    }

    /// Every change of the geometry drops the index, a copy has its own, and
    /// new material models keep it.
    #[test]
    fn the_index_follows_the_geometry() {
        let mut r = rng(6.0);
        let ring = |r: &mut Rng, n: usize, w: f64, h: f64| -> Vec<Pt> {
            let mut c: Vec<Pt> = (0..n)
                .map(|i| {
                    let t = i as f64 / (n - 1) as f64;
                    [w * t, h * (1.0 - t) + 0.3 * r.next()]
                })
                .collect();
            c.extend([[w, -h], [0.0, -h]]);
            c
        };
        fn check(r: &mut Rng, s: &Slope) {
            let mut fresh = s.clone();
            fresh.slice_index = OnceLock::new();
            // (Debug prints every digit)
            assert_eq!(
                format!("{:?}", s.slice_index()),
                format!("{:?}", fresh.slice_index())
            );
            for _ in 0..50 {
                assert_same_inside(s, uniform(r, 0.0, 90.0), uniform(r, -20.0, 20.0));
            }
        }
        let mut s = Slope::new();
        for _ in 0..40 {
            let (w, h) = (uniform(&mut r, 20.0, 80.0), uniform(&mut r, 3.0, 20.0));
            let n = 18 + pick(&mut r, 40);
            s.set_external_boundary(&ring(&mut r, n, w, h)).unwrap();
            check(&mut r, &s);
            let before = s.clone();
            let layer = |y: f64| -> Vec<Pt> {
                (0..30)
                    .map(|i| [w * i as f64 / 29.0, y + 0.1 * (i % 2) as f64])
                    .collect()
            };
            s.set_material_boundaries(&[layer(-0.3 * h)]).unwrap();
            check(&mut r, &s);
            s.set_material_boundaries(&[layer(-0.3 * h), layer(-0.6 * h)])
                .unwrap();
            check(&mut r, &s);
            check(&mut r, &before);

            let region = s.material_geometries()[0].material;
            let same_model = s.material(region).model.clone();
            s.set_material_model(region, same_model);
            assert!(s.slice_index.get().is_some());
            check(&mut r, &s);
            s.assign_material([0.5 * w, -0.9 * h], region).unwrap();
            assert!(s.slice_index.get().is_none());
            // a boundary that is refused
            assert!(s.set_external_boundary(&[[0.0, 0.0], [1.0, 0.0]]).is_err());
            check(&mut r, &s);
        }
    }
}
