//! The division of a slope into regions by many mutually crossing material
//! boundaries (issue #269): the regions are pinned bit for bit, so that a
//! change made for speed cannot change them, and the time is measured by an
//! ignored test.

use cslope_engine::error::{EngineError, ErrorKind};
use cslope_engine::model::geometry_ops::{
    polygonize_regions, polygonize_regions_detailed, polygonize_regions_until, Pt,
    RegionFacesResult,
};
use std::cell::Cell;
use std::rc::Rc;

/// A rectangle 100 by 50 (px, py).
fn rectangle() -> (Vec<f64>, Vec<f64>) {
    (vec![0.0, 100.0, 100.0, 0.0], vec![0.0, 0.0, 50.0, 50.0])
}

/// `n` straight boundaries from the left side to the right side of the
/// rectangle. The left ends rise evenly and the right ends fall along a
/// parabola, so every two boundaries cross once and no three cross in one
/// point.
fn crossing_boundaries(n: usize) -> Vec<Vec<Pt>> {
    (0..n)
        .map(|i| {
            let t = (i + 1) as f64 / (n + 1) as f64;
            vec![[0.0, 50.0 * t], [100.0, 50.0 * (1.0 - t * t)]]
        })
        .collect()
}

/// Boundaries of several vertices each: zigzags that cross each other many
/// times, a closed lens, a boundary that ends inside a region and one with
/// an end just short of the outline.
fn mixed_boundaries() -> Vec<Vec<Pt>> {
    let mut lines: Vec<Vec<Pt>> = (0..6)
        .map(|i| {
            let base = 8.0 + 6.0 * i as f64;
            (0..=10)
                .map(|k| {
                    let up = if (k + i) % 2 == 0 { 1.0 } else { -1.0 };
                    let y = if k == 0 || k == 10 {
                        base
                    } else {
                        base + up * (4.0 + 0.37 * i as f64 + 0.11 * k as f64)
                    };
                    [10.0 * k as f64, y]
                })
                .collect()
        })
        .collect();
    lines.push(vec![
        [40.0, 44.0],
        [47.0, 46.5],
        [55.0, 44.5],
        [48.0, 42.0],
        [40.0, 44.0],
    ]);
    lines.push(vec![[0.0, 47.0], [20.0, 46.0], [30.0, 47.5]]);
    lines.push(vec![[0.01, 3.0], [50.0, 2.0], [100.0, 4.0]]);
    lines
}

/// FNV-1a over everything in the result: the number of faces, of holes and
/// of vertices, the bits of every coordinate in order, the failure flag and
/// the dangling boundaries.
fn digest(r: &RegionFacesResult) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    let mut add = |v: u64| {
        for b in v.to_le_bytes() {
            h ^= b as u64;
            h = h.wrapping_mul(0x0000_0100_0000_01b3);
        }
    };
    add(r.faces.len() as u64);
    for f in &r.faces {
        add(f.outer.len() as u64);
        for p in &f.outer {
            add(p[0].to_bits());
            add(p[1].to_bits());
        }
        add(f.holes.len() as u64);
        for hole in &f.holes {
            add(hole.len() as u64);
            for p in hole {
                add(p[0].to_bits());
                add(p[1].to_bits());
            }
        }
    }
    add(r.failed as u64);
    add(r.dangling_boundaries.len() as u64);
    for &k in &r.dangling_boundaries {
        add(k as u64);
    }
    h
}

fn divide(lines: &[Vec<Pt>]) -> RegionFacesResult {
    let (px, py) = rectangle();
    polygonize_regions_detailed(&px, &py, lines).unwrap()
}

/// A small deterministic generator (a linear congruential one): a number
/// from 0 up to, not including, 1.
fn next(state: &mut u64) -> f64 {
    *state = state
        .wrapping_mul(6364136223846793005)
        .wrapping_add(1442695040888963407);
    ((*state >> 11) as f64) / ((1u64 << 53) as f64)
}

/// A model drawn from the generator: an outline of four to six vertices
/// and up to 30 boundaries of 2 to 12 vertices. In every third model the
/// vertices are on a coarse grid, so that boundaries pass through each
/// other's vertices, run along each other and along the outline (where
/// plain noding fails and snap rounding takes over); some boundaries start
/// on the outline, some reach outside it, some are closed.
fn random_model(state: &mut u64, k: usize) -> (Vec<f64>, Vec<f64>, Vec<Vec<Pt>>) {
    let on_grid = k.is_multiple_of(3);
    let coordinate = |state: &mut u64, lo: f64, hi: f64| {
        let v = lo + (hi - lo) * next(state);
        if on_grid {
            (v / 5.0).floor() * 5.0
        } else {
            v
        }
    };
    let (mut px, mut py) = (vec![0.0, 100.0, 100.0], vec![0.0, 0.0, 30.0]);
    if k.is_multiple_of(2) {
        px.push(60.0);
        py.push(50.0);
    }
    if k.is_multiple_of(5) {
        px.push(40.0);
        py.push(35.0);
    }
    px.push(0.0);
    py.push(50.0);
    let n = 1 + (next(state) * 30.0) as usize;
    let lines = (0..n)
        .map(|_| {
            let vertices = 2 + (next(state) * 11.0) as usize;
            let kind = (next(state) * 8.0) as usize;
            let (lo, hi) = if kind == 0 {
                (-20.0, 120.0)
            } else {
                (0.0, 100.0)
            };
            let mut line: Vec<Pt> = (0..vertices)
                .map(|_| {
                    [
                        coordinate(state, lo, hi),
                        coordinate(state, lo / 2.0, hi / 2.0),
                    ]
                })
                .collect();
            if kind == 1 {
                // from the left side to the right side, left to right
                line.sort_by(|a, b| a[0].total_cmp(&b[0]));
                line[0][0] = 0.0;
                line[vertices - 1] = [100.0, line[vertices - 1][1] * 0.6];
            }
            if kind == 2 && vertices > 3 {
                line[vertices - 1] = line[0];
            }
            line
        })
        .collect();
    (px, py, lines)
}

/// The digest of the regions, or of the error's message.
fn digest_of_division(division: &Result<RegionFacesResult, EngineError>) -> u64 {
    match division {
        Ok(r) => digest(r),
        Err(e) => e.message.bytes().fold(17, |h, b| h * 31 + b as u64),
    }
}

// The expected values below were computed before the changes of issue #269
// (commit a1fc9740): the regions, their order, the order of their vertices
// and every coordinate are the same bit for bit.

#[test]
fn twelve_crossing_boundaries_give_the_pinned_regions() {
    let r = divide(&crossing_boundaries(12));
    assert!(!r.failed);
    assert!(r.dangling_boundaries.is_empty());
    // 12 lines in general position cut a convex region into
    // 1 + 12 + 12 * 11 / 2 faces
    assert_eq!(r.faces.len(), 79);
    assert_eq!(
        r.faces[0].outer,
        vec![
            [100.0, 7.396449704142006],
            [100.0, 0.0],
            [0.0, 0.0],
            [0.0, 3.8461538461538463],
            [50.0, 26.77514792899408],
            [100.0, 7.396449704142006]
        ]
    );
    assert_eq!(
        r.faces[78].outer,
        vec![
            [100.0, 49.70414201183432],
            [100.0, 48.81656804733728],
            [81.24999999999996, 41.10576923076921],
            [100.0, 49.70414201183432]
        ]
    );
    assert_eq!(digest(&r), 0x59c7_9e62_8d63_7471);
}

#[test]
fn sixty_crossing_boundaries_give_the_pinned_regions() {
    let r = divide(&crossing_boundaries(60));
    assert!(!r.failed);
    assert_eq!(r.faces.len(), 1831);
    assert_eq!(digest(&r), 0xe4a6_bcb0_3198_2cec);
}

#[test]
fn mixed_boundaries_give_the_pinned_regions() {
    let r = divide(&mixed_boundaries());
    assert!(!r.failed);
    // the boundary that ends inside a region; the one that ends just short
    // of the outline is put on it
    assert_eq!(r.dangling_boundaries, vec![7]);
    assert_eq!(r.faces.len(), 56);
    assert_eq!(digest(&r), 0xc84d_2dee_7981_6abb);
}

#[test]
fn random_models_give_the_pinned_regions() {
    let mut state = 269u64;
    let mut all: u64 = 0;
    let (mut split, mut failed, mut dangling) = (0, 0, 0);
    for k in 0..60 {
        let (px, py, lines) = random_model(&mut state, k);
        // (divided once: the test also runs without --release since #276)
        let division = polygonize_regions_detailed(&px, &py, &lines);
        all = all.rotate_left(7) ^ digest_of_division(&division);
        if let Ok(r) = division {
            split += (r.faces.len() > 1) as usize;
            failed += r.failed as usize;
            dangling += !r.dangling_boundaries.is_empty() as usize;
        }
    }
    // the models are of the kinds meant: split, most with a boundary end
    // inside a region (so that snap rounding ran too)
    assert_eq!((split, failed, dangling), (60, 0, 60));
    assert_eq!(all, 0x19a8_4783_2678_a2de);
}

#[test]
fn a_division_that_is_never_stopped_gives_the_same_regions() {
    let (px, py) = rectangle();
    let lines = crossing_boundaries(60);
    let asked = Rc::new(Cell::new(0u32));
    let count = asked.clone();
    let stop = Rc::new(move || {
        count.set(count.get() + 1);
        false
    });
    let faces = polygonize_regions_until(&px, &py, &lines, stop).unwrap();
    assert_eq!(faces, polygonize_regions(&px, &py, &lines).unwrap());
    assert!(asked.get() > 0);
}

#[test]
fn a_stopped_division_ends_with_the_cancellation_error() {
    let (px, py) = rectangle();
    let lines = crossing_boundaries(60);
    for stop_at in [1, 2, 5, 12] {
        let asked = Rc::new(Cell::new(0u32));
        let count = asked.clone();
        let stop = Rc::new(move || {
            count.set(count.get() + 1);
            count.get() >= stop_at
        });
        let e = polygonize_regions_until(&px, &py, &lines, stop).unwrap_err();
        assert_eq!(e.kind, ErrorKind::Cancelled);
        // not asked again once it has said stop
        assert_eq!(asked.get(), stop_at);
    }
    // and the next division on the thread is not stopped
    assert_eq!(polygonize_regions(&px, &py, &lines).unwrap().len(), 1831);
}

/// The time of one division for 100 to 800 crossing boundaries with the
/// digest of each result, and the time a division of 800 takes to end once
/// it is told to stop. Run with
/// `cargo test --profile test-release -p cslope-engine --test region_division_unit -- --ignored --nocapture`.
///
/// Measured on a 4-core cloud machine (release, one thread), before and
/// after the changes of issue #269, with the same digests:
///
/// | Boundaries | Before | After |
/// |---|---|---|
/// | 100 | 0.05 s | 0.04 s |
/// | 200 | 0.26 s | 0.20 s |
/// | 400 | 2.0 s | 1.1 s |
/// | 800 | 116 s | 50 s |
///
/// At 800 the plain division loses the faces smaller than 1e-9 of the
/// slope (3647 of 320 401) and so does not cover it; snap rounding then
/// runs too (most of the time: every crossing against every boundary) and
/// gives the same faces, and the slope is left unsplit (`failed`). Measured
/// for issue #277: the faces lost are 0.0099 m² together, against the
/// 0.005 m² the cover may lack (1e-6 of the slope); the slope is left
/// unsplit from 679 boundaries on (0.00501 m² in 1768 faces; at 678,
/// 0.00499 m²). Below that, faces are lost without notice: none at 320
/// boundaries, 25 at 350, 100 of 80 201 at 400.
#[test]
#[ignore = "timing, about a minute"]
fn time_of_the_division_for_many_crossing_boundaries() {
    for n in [100, 200, 400, 800] {
        let lines = crossing_boundaries(n);
        let start = std::time::Instant::now();
        let r = divide(&lines);
        println!(
            "{n} boundaries: {:.3} s, {} faces, failed {}, digest {:#018x}",
            start.elapsed().as_secs_f64(),
            r.faces.len(),
            r.failed,
            digest(&r)
        );
    }
    let (px, py) = rectangle();
    let lines = crossing_boundaries(800);
    for limit in [0.05, 1.0, 10.0] {
        let start = std::time::Instant::now();
        let stop = Rc::new(move || start.elapsed().as_secs_f64() >= limit);
        let e = polygonize_regions_until(&px, &py, &lines, stop).unwrap_err();
        assert_eq!(e.kind, ErrorKind::Cancelled);
        println!(
            "800 boundaries, told to stop after {limit} s: ended after {:.3} s",
            start.elapsed().as_secs_f64()
        );
    }
}
