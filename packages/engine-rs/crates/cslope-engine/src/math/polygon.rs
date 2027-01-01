//! Port of packages/engine/src/math/polygon.ts
//!
//! Polygon area and point-in-polygon calculations.

/// Calculate the area of a polygon using the Shoelace formula (always
/// positive).
pub fn calculate_polygon_area(x: &[f64], y: &[f64]) -> f64 {
    let n = x.len();
    if n < 3 {
        return 0.0;
    }

    let mut area = 0.0;
    for i in 0..n {
        let j = (i + 1) % n;
        area += x[i] * y[j];
        area -= x[j] * y[i];
    }
    area.abs() / 2.0
}

/// Determine if a point (px, py) is inside a polygon using ray casting.
pub fn is_point_in_polygon(px: f64, py: f64, poly_x: &[f64], poly_y: &[f64]) -> bool {
    let n = poly_x.len();
    if n == 0 {
        return false;
    }
    let (poly_x, poly_y) = (&poly_x[..n], &poly_y[..n]);
    // The edge i, i + 1 (the order of the edges does not matter).
    let crossed = |i: usize, j: usize| {
        (poly_y[i] > py) != (poly_y[j] > py)
            && px
                < ((poly_x[j] - poly_x[i]) * (py - poly_y[i])) / (poly_y[j] - poly_y[i] + 1e-15)
                    + poly_x[i]
    };
    let mut inside = crossed(n - 1, 0);
    for i in 1..n {
        inside ^= crossed(i - 1, i);
    }
    inside
}

/// Clip a polygon by a half-plane ax + by + c >= 0 (Sutherland–Hodgman).
///
/// Returns the clipped polygon as ([x], [y]).
pub fn clip_polygon_halfplane(
    px: &[f64],
    py: &[f64],
    a: f64,
    b: f64,
    c: f64,
) -> (Vec<f64>, Vec<f64>) {
    let n = px.len();
    if n == 0 {
        return (Vec::new(), Vec::new());
    }

    let mut out_x: Vec<f64> = Vec::new();
    let mut out_y: Vec<f64> = Vec::new();

    for i in 0..n {
        let k = (i + 1) % n;
        let (p1x, p1y) = (px[i], py[i]);
        let (p2x, p2y) = (px[k], py[k]);

        let d1 = a * p1x + b * p1y + c;
        let d2 = a * p2x + b * p2y + c;

        let in1 = d1 >= -1e-12;
        let in2 = d2 >= -1e-12;

        if in1 {
            if in2 {
                // Both inside
                out_x.push(p2x);
                out_y.push(p2y);
            } else {
                // Leaving boundary: add intersection
                let dx = p2x - p1x;
                let dy = p2y - p1y;
                let denom = a * dx + b * dy;
                if denom.abs() > 1e-14 {
                    let t = -d1 / denom;
                    out_x.push(p1x + t * dx);
                    out_y.push(p1y + t * dy);
                }
            }
        } else if in2 {
            // Entering boundary: add intersection then vertex
            let dx = p2x - p1x;
            let dy = p2y - p1y;
            let denom = a * dx + b * dy;
            if denom.abs() > 1e-14 {
                let t = -d1 / denom;
                out_x.push(p1x + t * dx);
                out_y.push(p1y + t * dy);
            }
            out_x.push(p2x);
            out_y.push(p2y);
        }
    }

    (out_x, out_y)
}

/// Clip a polygon to a vertical strip [x_min, x_max].
///
/// Returns the clipped polygon as ([x], [y]).
pub fn clip_polygon_vertical(
    poly_x: &[f64],
    poly_y: &[f64],
    x_min: f64,
    x_max: f64,
) -> (Vec<f64>, Vec<f64>) {
    // Clip against xMin: x >= xMin  →  1·x + 0·y - xMin >= 0
    let (mut rx, mut ry) = clip_polygon_halfplane(poly_x, poly_y, 1.0, 0.0, -x_min);
    // Clip against xMax: x <= xMax  →  -1·x + 0·y + xMax >= 0
    if !rx.is_empty() {
        (rx, ry) = clip_polygon_halfplane(&rx, &ry, -1.0, 0.0, x_max);
    }
    (rx, ry)
}

/// Where the outline `coords` (closed or not) crosses itself, None when it
/// does not: two of its edges pass through each other, by more than 1e-6 of
/// its width, and the smaller of the two loops they make is more than a
/// millionth of the larger by area. So a crossing from rounded coordinates,
/// an edge run back along itself and a point where the outline only touches
/// itself are not reported; neither is a crossing where it has a point on
/// both edges. The edges are compared in order of x, each with those it
/// overlaps, so an outline of thousands of points takes no noticeable time.
pub fn outline_crossing(coords: &[[f64; 2]]) -> Option<[f64; 2]> {
    use crate::js::math::{hypot, max, min};
    type P = [f64; 2];
    let mut ring: Vec<P> = coords.to_vec();
    ring.dedup();
    if ring.len() > 1 && ring.first() == ring.last() {
        ring.pop();
    }
    let n = ring.len();
    if n < 4 || !ring.iter().all(|p| p[0].is_finite() && p[1].is_finite()) {
        return None;
    }
    // edge i runs from point i to point i + 1
    let at = |i: usize| ring[i % n];
    let left = |i: usize| min(at(i)[0], at(i + 1)[0]);
    let right = |i: usize| max(at(i)[0], at(i + 1)[0]);
    let mut order: Vec<usize> = (0..n).collect();
    order.sort_by(|&i, &j| left(i).total_cmp(&left(j)));
    let x_max = ring.iter().map(|p| p[0]).fold(f64::NEG_INFINITY, max);
    let tol = 1e-6 * (1.0 + (x_max - left(order[0])));

    // twice the area the outline sweeps about its first point, up to point i
    let o = ring[0];
    let sweep = |p: P, q: P| (p[0] - o[0]) * (q[1] - o[1]) - (q[0] - o[0]) * (p[1] - o[1]);
    let mut swept = vec![0.0; n + 1];
    for i in 0..n {
        swept[i + 1] = swept[i] + sweep(at(i), at(i + 1));
    }
    // signed distance of r from the line of edge i
    let side = |i: usize, r: P| {
        let (p, q) = (at(i), at(i + 1));
        ((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]))
            / hypot(&[q[0] - p[0], q[1] - p[1]])
    };
    // the side of edge i on which the outline leaves it, from point k on: the
    // points that lie on the edge are passed over; 0 when it runs past an end
    let beyond = |mut k: usize, i: usize| {
        let (p, q) = (at(i), at(i + 1));
        let length = hypot(&[q[0] - p[0], q[1] - p[1]]);
        loop {
            let (r, d) = (at(k), side(i, at(k)));
            let along = ((r[0] - p[0]) * (q[0] - p[0]) + (r[1] - p[1]) * (q[1] - p[1])) / length;
            if d.abs() > tol {
                return d;
            }
            if along <= 0.0 || along >= length {
                return 0.0;
            }
            k += 1;
        }
    };
    let across = |u: f64, v: f64| (u > tol && v < -tol) || (u < -tol && v > tol);

    for (k, &e) in order.iter().enumerate() {
        let (e_right, e_low, e_high) = (
            right(e) + tol,
            min(at(e)[1], at(e + 1)[1]) - tol,
            max(at(e)[1], at(e + 1)[1]) + tol,
        );
        for &f in &order[k + 1..] {
            if left(f) > e_right {
                break;
            }
            let (c, d) = (at(f), at(f + 1));
            if (c[1] > e_high && d[1] > e_high) || (c[1] < e_low && d[1] < e_low) {
                continue;
            }
            let (i, j) = (e.min(f), e.max(f));
            if j == i + 1 || (i == 0 && j == n - 1) {
                continue; // neighbors
            }
            let (a, b) = (at(i), at(i + 1));
            let (d1, d2) = (side(j, a), side(j, b));
            let (d3, d4) = (side(i, at(j)), side(i, at(j + 1)));
            // an edge that ends on the other one goes on to the next point off it
            let (after_b, after_d) = match (d2.abs() <= tol, d4.abs() <= tol) {
                (true, true) => continue,
                (true, false) => (beyond(i + 2, j), d4),
                (false, true) => (d2, beyond(j + 2, i)),
                (false, false) => (d2, d4),
            };
            if !across(d1, after_b) || !across(d3, after_d) {
                continue;
            }
            let t = d1 / (d1 - d2);
            let p = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
            let one = sweep(p, b) + (swept[j] - swept[i + 1]) + sweep(at(j), p);
            let (one, other) = (one.abs(), (swept[n] - one).abs());
            if min(one, other) > 1e-6 * max(one, other) {
                return Some(p);
            }
        }
    }
    None
}

/// Whether `p` lies inside the closed ring `ring` (even–odd rule, as
/// [`is_point_in_polygon`]).
pub fn point_in_ring(p: [f64; 2], ring: &[[f64; 2]]) -> bool {
    let xs: Vec<f64> = ring.iter().map(|c| c[0]).collect();
    let ys: Vec<f64> = ring.iter().map(|c| c[1]).collect();
    is_point_in_polygon(p[0], p[1], &xs, &ys)
}

/// Whether `p` lies on the edges of the closed ring `ring`, within `tol`.
pub fn point_on_ring(p: [f64; 2], ring: &[[f64; 2]], tol: f64) -> bool {
    (0..ring.len()).any(|i| {
        let a = ring[i];
        let b = ring[(i + 1) % ring.len()];
        let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
        let len2 = dx * dx + dy * dy;
        let t = if len2 > 0.0 {
            (((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let (qx, qy) = (a[0] + t * dx - p[0], a[1] + t * dy - p[1]);
        (qx * qx + qy * qy).sqrt() <= tol
    })
}
