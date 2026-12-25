//! Regression tests from the review of the geometry port (degenerate and
//! malformed input: boundaries of one point, "short py"; layer_top "NaN …").

use cslope_engine::math::polygon::calculate_polygon_area;
use cslope_engine::model::geometry_ops::*;

/// The regions of the polygon with the boundary `line`: one, as large as
/// the polygon, and no failure.
fn assert_whole(px: &[f64], py: &[f64], line: &[Pt]) {
    let r = polygonize_regions_detailed(px, py, &[line.to_vec()]).unwrap();
    assert_eq!(r.faces.len(), 1, "{line:?}");
    assert!(!r.failed, "{line:?}");
    let area = |ring: &[Pt]| {
        let (x, y): (Vec<f64>, Vec<f64>) = ring.iter().map(|p| (p[0], p[1])).unzip();
        calculate_polygon_area(&x, &y)
    };
    assert_eq!(area(&r.faces[0].outer), calculate_polygon_area(px, py));
    assert!(r.faces[0].holes.is_empty());
}

#[test]
fn a_boundary_of_one_point_leaves_a_polygon_whole() {
    let (px, py) = ([0.0, 10.0, 5.0], [0.0, 0.0, 8.0]);
    for p in [
        [10.0, 0.0], // a vertex
        [5.0, 0.0],  // on an edge
        [5.0, 3.0],  // inside
        [20.0, 1.0], // outside
    ] {
        assert_whole(&px, &py, &[p, p]);
    }
    // the first vertex, three times
    assert_whole(&px, &py, &[[0.0, 0.0]; 3]);
}

#[test]
fn a_boundary_of_one_point_leaves_a_rectangle_whole() {
    let (px, py) = ([0.0, 10.0, 10.0, 0.0, 0.0], [0.0, 0.0, 10.0, 10.0, 0.0]);
    for p in [[5.0, 5.0], [10.0, 5.0], [10.0, 10.0], [0.0, 0.0]] {
        assert_whole(&px, &py, &[p, p]);
    }
    // the same square with a repeated vertex
    let (px, py) = (
        [0.0, 10.0, 10.0, 10.0, 0.0, 0.0],
        [0.0, 0.0, 0.0, 10.0, 10.0, 0.0],
    );
    assert_whole(&px, &py, &[[5.0, 5.0], [5.0, 5.0]]);
}

#[test]
fn unequal_x_and_y_lengths_do_not_panic() {
    // TypeScript reads a missing value as undefined (NaN in arithmetic);
    // Rust reads NaN. Outputs are compared with TypeScript where they
    // agree (fixtures); here every public function just has to return.
    let long = [0.0, 10.0, 10.0, 0.0, 0.0];
    let short = [0.0, 0.0, 10.0];
    let empty: [f64; 0] = [];
    for (a, b) in [
        (&long[..], &short[..]),
        (&short[..], &long[..]),
        (&long[..], &empty[..]),
    ] {
        let _ = polyline_y_at_x(a, b, 5.0);
        let _ = get_surface_line(a, b);
        let _ = polyline_y_at_side(a, b, 5.0, Side::Left);
        let _ = polyline_y_from(a, b, 5.0, Side::Right);
        let _ = polyline_y_from(a, b, 50.0, Side::Right);
        let _ = clip_line_to_surface(a, b, &long, &long);
        let _ = clip_line_to_surface(&long, &long, a, b);
        let _ = polygonize_regions_detailed(a, b, &[vec![[-1.0, 5.0], [11.0, 5.0]]]);
        let g = create_geometry_with_material(a, b, MaterialId(0), true);
        let _ = material_layer_top_at(&[g], MaterialId(0), 5.0, 2.0);
        let g = create_geometry_with_material(a, b, MaterialId(0), false);
        let _ = material_layer_top_at(&[g], MaterialId(0), 5.0, 2.0);
    }
    // the cases that agree with TypeScript: without a y of its own the first
    // vertex is not equal to its copy that closes the ring
    let r = polygonize_regions_detailed(&long, &empty, &[vec![[-1.0, 5.0], [11.0, 5.0]]]);
    assert_eq!(
        r.unwrap_err().message,
        "Points of LinearRing do not form a closed linestring"
    );
    let g = create_geometry_with_material(
        &[0.0, 10.0, 10.0, 0.0],
        &[0.0, 0.0, 5.0],
        MaterialId(0),
        false,
    );
    assert_eq!(material_layer_top_at(&[g], MaterialId(0), 5.0, 2.0), None);
}

#[test]
fn a_nan_vertex_beside_a_full_boundary_divides_as_in_javascript() {
    // The x ranges of the chains are sorted with a NaN among them, where
    // the order is that of JavaScript's sort: the line with the NaN end is
    // left out and the other divides the rectangle. With the NaN last the
    // division fails.
    let r = polygonize_regions_detailed(
        &[0.0, 100.0, 100.0, 0.0],
        &[0.0, 0.0, 50.0, 50.0],
        &[
            vec![[-10.0, 10.0], [110.0, 10.0]],
            vec![[0.0, 10.0], [f64::NAN, 10.0]],
        ],
    )
    .unwrap();
    assert!(!r.failed);
    let outer: Vec<_> = r.faces.iter().map(|f| f.outer.clone()).collect();
    assert_eq!(
        outer,
        [
            [
                [100.0, 10.0],
                [100.0, 0.0],
                [0.0, 0.0],
                [0.0, 10.0],
                [100.0, 10.0]
            ],
            [
                [0.0, 10.0],
                [0.0, 50.0],
                [100.0, 50.0],
                [100.0, 10.0],
                [0.0, 10.0]
            ],
        ]
    );
}

#[test]
fn nan_coordinates_in_layer_tops_do_not_panic() {
    // The review's reproduction: zigzag outlines with a NaN vertex made the
    // sort of the extents panic (std's sort on an inconsistent comparator).
    let mut s: u64 = 12345;
    let mut rnd = || {
        s = s
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (s >> 11) as f64 / (1u64 << 53) as f64
    };
    for _ in 0..300 {
        let mut px = vec![];
        let mut py = vec![];
        for _ in 0..80 {
            px.push(0.0);
            py.push(rnd() * 100.0);
            px.push(1.0);
            py.push(rnd() * 100.0);
        }
        let nan_at = (rnd() * 160.0) as usize;
        py[nan_at] = f64::NAN;
        let g = create_geometry_with_material(&px, &py, MaterialId(0), false);
        let _ = material_layer_top_at(&[g], MaterialId(0), 0.5, 10.0);
    }
    let g = create_geometry_with_material(
        &[0.0, 10.0, 10.0, 0.0],
        &[0.0, 0.0, 5.0, 5.0],
        MaterialId(0),
        true,
    );
    assert_eq!(
        material_layer_top_at(std::slice::from_ref(&g), MaterialId(0), 5.0, f64::NAN),
        None
    );
    assert_eq!(
        material_layer_top_at(&[g], MaterialId(0), f64::NAN, 2.0),
        None
    );
}
