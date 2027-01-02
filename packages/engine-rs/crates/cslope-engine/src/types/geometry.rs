//! Port of packages/engine/src/types/geometry.ts
//!
//! Geometry type definitions for slope stability analysis. These are the
//! engine's internal types; a material is referred to by its `MaterialId`
//! in the slope's table, and a slice is serialized through the slope (the
//! `WithSlope` wrapper of ARCHITECTURE.md §1, which resolves the id to
//! `{ name, color, model }`).

use crate::math::polygon::is_point_in_polygon;
use crate::types::hoek_brown::HoekBrownParameters;
use crate::types::material::MaterialId;
use crate::types::material_models::{MaterialModel, ShearNormalModel};
use crate::types::reinforcement::ReinforcementForce;
use std::sync::Arc;

/// Represents a polygon region with an associated material.
/// Used for material layers in the slope model.
#[derive(Debug, Clone, PartialEq)]
pub struct GeometryWithMaterial {
    /// X-coordinates of polygon vertices.
    pub px: Vec<f64>,
    /// Y-coordinates of polygon vertices.
    pub py: Vec<f64>,
    /// Associated material.
    pub material: MaterialId,
    /// Cached minimum X bound (None for clipped fragments).
    pub x_min: Option<f64>,
    /// Cached maximum X bound (None for clipped fragments).
    pub x_max: Option<f64>,
    /// Cached maximum Y bound (None for clipped fragments).
    pub y_max: Option<f64>,
}

impl GeometryWithMaterial {
    /// Whether (x, y) is inside the region, by `is_point_in_polygon`. Of a
    /// point as high as its highest vertex or higher the ray casting crosses
    /// no edge: the regions below a point are not cast through.
    pub fn contains(&self, x: f64, y: f64) -> bool {
        !self.y_max.is_some_and(|top| y >= top) && is_point_in_polygon(x, y, &self.px, &self.py)
    }
}

/// Represents a slip surface (circular arc discretized as polyline).
#[derive(Debug, Clone, PartialEq, Default)]
pub struct SlipSurface {
    /// Coordinate pairs [[x0,y0], [x1,y1], ...].
    pub geometry: Vec<[f64; 2]>,
    /// X-coordinates of the surface.
    pub px: Vec<f64>,
    /// Y-coordinates of the surface.
    pub py: Vec<f64>,
    /// Leftmost X.
    pub x_left: f64,
    /// Rightmost X.
    pub x_right: f64,
    /// Lowest Y.
    pub y_bottom: f64,
    /// Highest Y.
    pub y_top: f64,
}

/// Represents a single vertical slice through the slope.
///
/// In TypeScript a plain interface rather than a class with heavy mutable
/// state; the solver functions operate on these immutably where possible.
/// Field names follow TypeScript's (`R`, `U` as `r`, `u`).
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Slice {
    /// Center X of slice.
    pub x: f64,
    /// Left X boundary.
    pub x_left: f64,
    /// Right X boundary.
    pub x_right: f64,
    /// Top Y at left edge.
    pub y0_top: f64,
    /// Top Y at right edge.
    pub y1_top: f64,
    /// Mean top Y.
    pub y_top: f64,
    /// Bottom Y at left edge (on circle).
    pub y0_bottom: f64,
    /// Bottom Y at right edge (on circle).
    pub y1_bottom: f64,
    /// Mean bottom Y.
    pub y_bottom: f64,
    /// Slice width (m).
    pub width: f64,
    /// Slice height (m).
    pub height: f64,
    /// Slice area (m²).
    pub area: f64,
    /// Base inclination angle (rad).
    pub alpha: f64,
    /// Length of the slice's straight base (m): on a circle the chord.
    pub base_length: f64,
    /// Slice weight (kN).
    pub weight: f64,
    /// Distance from circle center to slice midpoint.
    pub dx: f64,
    /// Height from center of rotation to midpoint.
    pub e: f64,
    /// `R`: moment arm of the base shear about the centre (m): the
    /// perpendicular distance from the centre to the base line, on a circle
    /// R·cos(Δθ/2) with Δθ the angle the slice subtends (Fredlund & Krahn
    /// 1977).
    pub r: f64,
    /// Moment arm of the base normal force about the axis point (m),
    /// positive where the normal force drives; 0 on a circle.
    pub normal_arm: Option<f64>,
    /// The slice is on a circle (its base a chord of the circle).
    pub circular: Option<bool>,
    /// UDL force on slice (kN).
    pub udl: f64,
    /// Line load force on slice (kN).
    pub ll: f64,
    /// Whether the slice is geometrically valid.
    pub is_valid: bool,
    /// Base material at the slice bottom.
    pub base_material: Option<MaterialId>,
    /// Effective cohesion at base (kPa).
    pub cohesion: f64,
    /// Undrained cohesion at base (kPa).
    pub cohesion_undrained: f64,
    /// Part of the characteristic `cohesion` that is undrained shear strength
    /// (lime-cement columns in their drained limit: (1 − a)·cu,soil), which
    /// takes γcu when design values are formed. Not set: 0.
    pub cohesion_undrained_part: Option<f64>,
    /// Matric suction at the base centre (kPa, > 0): the negative pore
    /// pressure −u above the water line, set only on a base in a material
    /// with φb (`UnsaturatedStrength`) above its water line. U stays 0 there.
    pub suction: Option<f64>,
    /// Part of `cohesion` that is strength from that suction,
    /// min(suction, maxSuction)·tan φb (kPa); a design value, like
    /// `cohesion`, when partial factors are applied (γc′). Not set: 0.
    pub suction_strength: Option<f64>,
    /// Friction angle at base (deg).
    pub friction_angle: f64,
    /// Friction angle at base (rad).
    pub phi: f64,
    /// `U`: pore water pressure at the base centre (kPa), not a force: the
    /// force on the base is U · baseLength.
    pub u: f64,
    /// The part of U from the water lines or the waternet alone (kPa), set
    /// only where rᵤ or B-bar add to it.
    pub u_water: Option<f64>,
    /// Weight of free water standing on the slice top (kN).
    pub water_load: Option<f64>,
    /// Horizontal external force on the slice (kN), positive in the sliding
    /// direction (+x in canonical coordinates): water pressure on an inclined
    /// ground surface or in a tension crack.
    pub h_force: Option<f64>,
    /// Driving moment about the circle centre (kN·m) of the external water
    /// forces that is not already included as (weight + loads) × dx.
    pub extra_moment: Option<f64>,
    /// Reinforcement forces on the slice, [downward, horizontal (+x), extra
    /// moment] per metre, like the loads above: the moment beyond
    /// downward·dx. Active forces are applied as they are, passive ones
    /// divided by the trial FOS.
    pub reinforcement_active: Option<[f64; 3]>,
    pub reinforcement_passive: Option<[f64; 3]>,
    /// The individual reinforcement forces acting on the slice.
    pub reinforcement_forces: Option<Vec<ReinforcementForce>>,
    /// Combined method: the undrained strength governed in the last solve.
    pub undrained_governs: Option<bool>,
    /// When `true`, the solver uses Combined method (min of drained/undrained).
    pub is_combined: Option<bool>,
    /// A base in Hoek–Brown rock: `cohesion` and `phi` are the instantaneous
    /// parameters at the base's effective normal stress, updated by the
    /// analysis (solvers.ts).
    pub hoek_brown: Option<HoekBrownParameters>,
    /// The strength model at the base when not the base material's own (its
    /// `aboveWater` model). Shared, never deep-cloned.
    pub strength_model: Option<Arc<MaterialModel>>,
    /// Elevation of the slice's centre of gravity (the weight's), where a horizontal seismic force acts.
    pub y_centroid: Option<f64>,
    /// A shear-normal function at the base, updated like `hoek_brown`. Shared.
    pub shear_normal: Option<Arc<ShearNormalModel>>,
    /// When `true`, any slip surface passing through this slice should
    /// be treated as infinitely stable and excluded from the search.
    pub skip_surface: Option<bool>,
    /// When `true`, the slip surface has entered impenetrable material
    /// and the entire surface must be rejected.
    pub impenetrable: Option<bool>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::property_helpers::{rng, uniform};

    /// The ray casting edge by edge, from the last vertex to the first.
    fn by_scan(px: f64, py: f64, poly_x: &[f64], poly_y: &[f64]) -> bool {
        let n = poly_x.len();
        let mut inside = false;
        for i in 0..n {
            let j = (i + 1) % n;
            if (poly_y[i] > py) != (poly_y[j] > py)
                && px
                    < ((poly_x[j] - poly_x[i]) * (py - poly_y[i])) / (poly_y[j] - poly_y[i] + 1e-15)
                        + poly_x[i]
            {
                inside = !inside;
            }
        }
        inside
    }

    #[test]
    fn a_point_is_in_a_polygon_as_by_the_plain_scan_also_on_its_edges() {
        let mut r = rng(3.0);
        let mut inside = 0;
        for round in 0..3000 {
            let n = (r.next() * 9.0) as usize; // (also none, one and two)
            let grid = round % 2 == 0; // level, vertical and repeated edges
            let mut at = || {
                let v = uniform(&mut r, -5.0, 5.0);
                if grid {
                    v.floor()
                } else {
                    v
                }
            };
            let px: Vec<f64> = (0..n).map(|_| at()).collect();
            let py: Vec<f64> = (0..n).map(|_| at()).collect();
            let mut points: Vec<[f64; 2]> = (0..20).map(|_| [at(), at()]).collect();
            for i in 0..n {
                let j = (i + 1) % n;
                points.push([px[i], py[i]]);
                points.push([(px[i] + px[j]) / 2.0, (py[i] + py[j]) / 2.0]);
                points.push([px[i], py[j]]);
            }
            let top = crate::js::math::max_of(&py);
            let region = |y_max| GeometryWithMaterial {
                px: px.clone(),
                py: py.clone(),
                material: MaterialId(0),
                x_min: None,
                x_max: None,
                y_max,
            };
            let (with_top, without) = (region(Some(top)), region(None));
            for [x, y] in points {
                let expected = by_scan(x, y, &px, &py);
                assert_eq!(is_point_in_polygon(x, y, &px, &py), expected);
                assert_eq!(with_top.contains(x, y), expected);
                assert_eq!(without.contains(x, y), expected);
                inside += usize::from(expected);
            }
        }
        assert!(inside > 5000);
    }
}
