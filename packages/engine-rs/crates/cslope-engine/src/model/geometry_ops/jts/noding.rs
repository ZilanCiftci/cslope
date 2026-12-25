//! Snap-rounding noding as jsts 2.12.1 does it: `GeometryNoder` with an
//! `MCIndexSnapRounder` (Hobby's snap rounding, JTS's older version).
//!
//! 1. Interior intersections of all segments are found with a line
//!    intersector carrying the fixed precision model, so a proper crossing
//!    is rounded to the grid; they are added as nodes.
//! 2. Every intersection point is a hot pixel (the grid cell around the
//!    rounded point, in scaled coordinates); every segment passing through
//!    it gets a node at the (rounded) intersection point.
//! 3. Every vertex is a hot pixel too; a segment of another string, or a
//!    non-adjacent one of its own, passing through it gets a node at the
//!    vertex (not rounded), and the vertex itself becomes a node.
//!
//! Input vertices are not moved: only intersection points are rounded.
//! Nodes are kept per string in a sorted set, so the result does not depend
//! on the order in which jsts's spatial index visits the segments; the set
//! of segments a hot pixel is tested against does (a monotone chain is
//! descended only where its sub-envelope meets the pixel's safe envelope),
//! and that is reproduced with the same chains and recursion.

use super::algorithm::{
    env_intersects_seg, js_max, js_min, js_round, octant, orientation_index, Coord, Envelope,
    JtsError, JtsResult, LineIntersector, PrecisionModel,
};
use super::envelope_index::{has_nan, EnvelopeIndex};
use std::cmp::Ordering;

/// A `SegmentNode`.
#[derive(Debug, Clone, Copy)]
struct SegmentNode {
    coord: Coord,
    segment_index: usize,
    segment_octant: i32,
    is_interior: bool,
}

/// `SegmentPointComparator.compare`.
fn segment_point_compare(octant: i32, p0: &Coord, p1: &Coord) -> Ordering {
    if p0 == p1 {
        return Ordering::Equal;
    }
    let rel = |a: f64, b: f64| -> i32 {
        if a < b {
            -1
        } else if a > b {
            1
        } else {
            0
        }
    };
    let x = rel(p0.x, p1.x);
    let y = rel(p0.y, p1.y);
    let cmp = |s0: i32, s1: i32| -> Ordering {
        if s0 < 0 {
            return Ordering::Less;
        }
        if s0 > 0 {
            return Ordering::Greater;
        }
        if s1 < 0 {
            return Ordering::Less;
        }
        if s1 > 0 {
            return Ordering::Greater;
        }
        Ordering::Equal
    };
    match octant {
        0 => cmp(x, y),
        1 => cmp(y, x),
        2 => cmp(y, -x),
        3 => cmp(-x, y),
        4 => cmp(-x, -y),
        5 => cmp(-y, -x),
        6 => cmp(-y, x),
        7 => cmp(x, -y),
        _ => Ordering::Equal,
    }
}

impl SegmentNode {
    /// `SegmentNode.compareTo`.
    fn compare(&self, other: &SegmentNode) -> Ordering {
        if self.segment_index < other.segment_index {
            return Ordering::Less;
        }
        if self.segment_index > other.segment_index {
            return Ordering::Greater;
        }
        if self.coord == other.coord {
            return Ordering::Equal;
        }
        if !self.is_interior {
            return Ordering::Less;
        }
        if !other.is_interior {
            return Ordering::Greater;
        }
        segment_point_compare(self.segment_octant, &self.coord, &other.coord)
    }
}

/// A `NodedSegmentString`: points and node list.
struct NodedString {
    pts: Vec<Coord>,
    nodes: Vec<SegmentNode>,
}

impl NodedString {
    fn new(pts: Vec<Coord>) -> NodedString {
        NodedString {
            pts,
            nodes: Vec::new(),
        }
    }

    fn segment_octant(&self, index: usize) -> i32 {
        if index == self.pts.len() - 1 {
            return -1;
        }
        let (p0, p1) = (self.pts[index], self.pts[index + 1]);
        if p0 == p1 {
            0
        } else {
            octant(&p0, &p1)
        }
    }

    /// `SegmentNodeList.add`.
    fn node_add(&mut self, coord: Coord, segment_index: usize) {
        let node = SegmentNode {
            coord,
            segment_index,
            segment_octant: self.segment_octant(segment_index),
            is_interior: coord != self.pts[segment_index],
        };
        if let Err(pos) = self.nodes.binary_search_by(|n| n.compare(&node)) {
            self.nodes.insert(pos, node);
        }
    }

    /// `NodedSegmentString.addIntersection(intPt, segmentIndex)`.
    fn add_intersection(&mut self, int_pt: Coord, segment_index: usize) {
        let mut normalized = segment_index;
        let next = normalized + 1;
        if next < self.pts.len() && int_pt == self.pts[next] {
            normalized = next;
        }
        self.node_add(int_pt, normalized);
    }

    /// `SegmentNodeList.addSplitEdges`.
    fn split(&mut self, out: &mut Vec<Vec<Coord>>) {
        let max_seg = self.pts.len() - 1;
        self.node_add(self.pts[0], 0);
        self.node_add(self.pts[max_seg], max_seg);
        // addCollapsedNodes
        let mut collapsed: Vec<usize> = Vec::new();
        for k in 1..self.nodes.len() {
            let (ei0, ei1) = (self.nodes[k - 1], self.nodes[k]);
            if ei0.coord != ei1.coord {
                continue;
            }
            let mut between = ei1.segment_index as isize - ei0.segment_index as isize;
            if !ei1.is_interior {
                between -= 1;
            }
            if between == 1 {
                collapsed.push(ei0.segment_index + 1);
            }
        }
        for i in 0..self.pts.len().saturating_sub(2) {
            if self.pts[i] == self.pts[i + 2] {
                collapsed.push(i + 1);
            }
        }
        for v in collapsed {
            self.node_add(self.pts[v], v);
        }
        for k in 1..self.nodes.len() {
            let (ei0, ei1) = (self.nodes[k - 1], self.nodes[k]);
            out.push(self.split_edge_pts(&ei0, &ei1));
        }
    }

    /// `SegmentNodeList.createSplitEdgePts`.
    fn split_edge_pts(&self, ei0: &SegmentNode, ei1: &SegmentNode) -> Vec<Coord> {
        let npts = ei1.segment_index - ei0.segment_index + 2;
        if npts == 2 {
            return vec![ei0.coord, ei1.coord];
        }
        let last_seg_start = self.pts[ei1.segment_index];
        let use_int_pt1 = ei1.is_interior || ei1.coord != last_seg_start;
        let mut pts = Vec::with_capacity(npts);
        pts.push(ei0.coord);
        for i in (ei0.segment_index + 1)..=ei1.segment_index {
            pts.push(self.pts[i]);
        }
        if use_int_pt1 {
            pts.push(ei1.coord);
        }
        pts
    }
}

/// An index `MonotoneChain` (`MonotoneChainBuilder`, repeated points allowed).
#[derive(Debug, Clone, Copy)]
struct Chain {
    string: usize,
    start: usize,
    end: usize,
}

fn quadrant_unchecked(p0: &Coord, p1: &Coord) -> i32 {
    match (p1.x >= p0.x, p1.y >= p0.y) {
        (true, true) => 0,
        (false, true) => 1,
        (false, false) => 2,
        (true, false) => 3,
    }
}

fn find_chain_end(pts: &[Coord], start: usize) -> usize {
    let mut safe_start = start;
    while safe_start < pts.len() - 1 && pts[safe_start] == pts[safe_start + 1] {
        safe_start += 1;
    }
    if safe_start >= pts.len() - 1 {
        return pts.len() - 1;
    }
    let chain_quad = quadrant_unchecked(&pts[safe_start], &pts[safe_start + 1]);
    let mut last = start + 1;
    while last < pts.len() {
        if pts[last - 1] != pts[last] {
            let quad = quadrant_unchecked(&pts[last - 1], &pts[last]);
            if quad != chain_quad {
                break;
            }
        }
        last += 1;
    }
    last - 1
}

fn build_chains(strings: &[NodedString]) -> Vec<Chain> {
    let mut chains = Vec::new();
    for (si, s) in strings.iter().enumerate() {
        let pts = &s.pts;
        let mut chain_start = 0usize;
        loop {
            let chain_end = find_chain_end(pts, chain_start);
            chains.push(Chain {
                string: si,
                start: chain_start,
                end: chain_end,
            });
            chain_start = chain_end;
            if chain_start >= pts.len() - 1 {
                break;
            }
        }
    }
    chains
}

/// The chains with an index of their envelopes (the box of a chain's two
/// end points, as `snap_hot_pixel` tests it).
struct ChainIndex {
    chains: Vec<Chain>,
    index: EnvelopeIndex,
    /// The chains with a NaN in their envelope, which the index leaves out.
    nan: Vec<usize>,
}

impl ChainIndex {
    fn new(chains: Vec<Chain>, strings: &[NodedString]) -> ChainIndex {
        let envelopes = chains
            .iter()
            .map(|ch| {
                let pts = &strings[ch.string].pts;
                Envelope::of_points(&pts[ch.start], &pts[ch.end])
            })
            .collect();
        let (index, nan) = EnvelopeIndex::new(envelopes);
        ChainIndex { chains, index, nan }
    }

    /// Puts into `found` (the caller's buffer, cleared first) the chains
    /// whose envelope may intersect `env`, in ascending order: every chain
    /// whose envelope does, and every chain when a NaN keeps the index
    /// from telling.
    fn candidates(&self, env: &Envelope, found: &mut Vec<usize>) {
        found.clear();
        if has_nan(env) {
            found.extend(0..self.chains.len());
        } else {
            self.index.query(env, found);
            found.extend_from_slice(&self.nan);
            found.sort();
        }
    }
}

/// A `HotPixel`.
struct HotPixel {
    original: Coord,
    pt: Coord,
    scale: f64,
    minx: f64,
    maxx: f64,
    miny: f64,
    maxy: f64,
    corner: [Coord; 4],
}

const SAFE_ENV_EXPANSION_FACTOR: f64 = 0.75;

impl HotPixel {
    fn new(pt: Coord, scale: f64) -> HotPixel {
        let scaled = if scale != 1.0 {
            Coord::new(js_round(pt.x * scale), js_round(pt.y * scale))
        } else {
            pt
        };
        let tolerance = 0.5;
        let (minx, maxx) = (scaled.x - tolerance, scaled.x + tolerance);
        let (miny, maxy) = (scaled.y - tolerance, scaled.y + tolerance);
        HotPixel {
            original: pt,
            pt: scaled,
            scale,
            minx,
            maxx,
            miny,
            maxy,
            corner: [
                Coord::new(maxx, maxy),
                Coord::new(minx, maxy),
                Coord::new(minx, miny),
                Coord::new(maxx, miny),
            ],
        }
    }

    fn safe_envelope(&self) -> Envelope {
        let t = SAFE_ENV_EXPANSION_FACTOR / self.scale;
        Envelope {
            minx: self.original.x - t,
            maxx: self.original.x + t,
            miny: self.original.y - t,
            maxy: self.original.y + t,
        }
    }

    fn intersects(&self, li: &mut LineIntersector, p0: &Coord, p1: &Coord) -> bool {
        if self.scale == 1.0 {
            return self.intersects_scaled(li, p0, p1);
        }
        let s0 = Coord::new(js_round(p0.x * self.scale), js_round(p0.y * self.scale));
        let s1 = Coord::new(js_round(p1.x * self.scale), js_round(p1.y * self.scale));
        self.intersects_scaled(li, &s0, &s1)
    }

    fn intersects_scaled(&self, li: &mut LineIntersector, p0: &Coord, p1: &Coord) -> bool {
        let seg_minx = js_min(p0.x, p1.x);
        let seg_maxx = js_max(p0.x, p1.x);
        let seg_miny = js_min(p0.y, p1.y);
        let seg_maxy = js_max(p0.y, p1.y);
        let outside = self.maxx < seg_minx
            || self.minx > seg_maxx
            || self.maxy < seg_miny
            || self.miny > seg_maxy;
        if outside {
            return false;
        }
        self.intersects_tolerance_square(li, p0, p1)
    }

    /// The intersection of the segment with the side of the pixel from
    /// corner `e` to the next one, left in `li`.
    ///
    /// The line intersector asks on which side of the segment each end of
    /// the pixel's side lies, so the four sides asked for each of the four
    /// corners twice. Here each corner is asked once and its side kept in
    /// `sides`. When both corners of a pixel side are strictly on one side
    /// of the segment, the intersector answers "no intersection" (from its
    /// envelope test or from these two orientations, which are the same
    /// numbers), so the call is left out and that answer is set. In every
    /// other case the intersector is called as before. Most segments a
    /// long line is tested against pass the pixel at a distance, with all
    /// four corners on one side (issue #277).
    fn side_intersection(
        &self,
        li: &mut LineIntersector,
        p0: &Coord,
        p1: &Coord,
        e: usize,
        sides: &mut [Option<i32>; 4],
    ) {
        let next = (e + 1) % 4;
        let mut side =
            |k: usize| *sides[k].get_or_insert_with(|| orientation_index(p0, p1, &self.corner[k]));
        let (a, b) = (side(e), side(next));
        if (a > 0 && b > 0) || (a < 0 && b < 0) {
            li.set_no_intersection(p0, p1, &self.corner[e], &self.corner[next]);
        } else {
            li.compute_intersection(p0, p1, &self.corner[e], &self.corner[next]);
        }
    }

    fn intersects_tolerance_square(
        &self,
        li: &mut LineIntersector,
        p0: &Coord,
        p1: &Coord,
    ) -> bool {
        let mut intersects_left = false;
        let mut intersects_bottom = false;
        let mut sides: [Option<i32>; 4] = [None; 4];
        self.side_intersection(li, p0, p1, 0, &mut sides);
        if li.is_proper() {
            return true;
        }
        self.side_intersection(li, p0, p1, 1, &mut sides);
        if li.is_proper() {
            return true;
        }
        if li.has_intersection() {
            intersects_left = true;
        }
        self.side_intersection(li, p0, p1, 2, &mut sides);
        if li.is_proper() {
            return true;
        }
        if li.has_intersection() {
            intersects_bottom = true;
        }
        self.side_intersection(li, p0, p1, 3, &mut sides);
        if li.is_proper() {
            return true;
        }
        if intersects_left && intersects_bottom {
            return true;
        }
        if *p0 == self.pt {
            return true;
        }
        if *p1 == self.pt {
            return true;
        }
        false
    }
}

/// `MCIndexPointSnapper.snap(hotPixel, parentEdge, vertexIndex)`: adds a
/// node at the pixel's point to every selected segment through the pixel.
fn snap_hot_pixel(
    hp: &HotPixel,
    parent: Option<(usize, usize)>,
    chains: &ChainIndex,
    found: &mut Vec<usize>,
    strings: &mut [NodedString],
    li: &mut LineIntersector,
) -> JtsResult<bool> {
    let env = hp.safe_envelope();
    let mut is_node_added = false;
    // The chains whose envelope can meet the pixel's, in their order (the
    // others are skipped by the envelope test below). The index helps
    // where the chains are short; a long straight line's envelope holds
    // most pixels, so n crossing lines still cost n² pixels times n lines
    // here (issue #269).
    chains.candidates(&env, found);
    for &ci in found.iter() {
        let ch = &chains.chains[ci];
        let pts_env = {
            let pts = &strings[ch.string].pts;
            Envelope::of_points(&pts[ch.start], &pts[ch.end])
        };
        if !pts_env.intersects(&env) {
            continue;
        }
        super::cancel::tick()?;
        let mut selected: Vec<usize> = Vec::new();
        compute_select(
            &strings[ch.string].pts,
            &env,
            ch.start,
            ch.end,
            &mut selected,
        );
        for start_index in selected {
            if let Some((ps, vi)) = parent {
                if ps == ch.string && (start_index == vi || start_index + 1 == vi) {
                    continue;
                }
            }
            // HotPixel.addSnappedNode
            let s = &strings[ch.string];
            let (p0, p1) = (s.pts[start_index], s.pts[start_index + 1]);
            if hp.intersects(li, &p0, &p1) {
                strings[ch.string].add_intersection(hp.original, start_index);
                is_node_added = true;
            }
        }
    }
    Ok(is_node_added)
}

/// `MonotoneChain.computeSelect`: a leaf segment is selected without its
/// own envelope test.
fn compute_select(pts: &[Coord], env: &Envelope, start0: usize, end0: usize, out: &mut Vec<usize>) {
    if end0 - start0 == 1 {
        out.push(start0);
        return;
    }
    if !env.intersects_segment(&pts[start0], &pts[end0]) {
        return;
    }
    let mid = (start0 + end0) / 2;
    if start0 < mid {
        compute_select(pts, env, start0, mid, out);
    }
    if mid < end0 {
        compute_select(pts, env, mid, end0, out);
    }
}

/// `MonotoneChain.computeOverlaps` with the `InteriorIntersectionFinderAdder`.
#[allow(clippy::too_many_arguments)]
fn compute_overlaps(
    strings: &mut [NodedString],
    a: usize,
    start0: usize,
    end0: usize,
    b: usize,
    start1: usize,
    end1: usize,
    li: &mut LineIntersector,
    found: &mut Vec<Coord>,
) {
    if end0 - start0 == 1 && end1 - start1 == 1 {
        if a == b && start0 == start1 {
            return;
        }
        let p00 = strings[a].pts[start0];
        let p01 = strings[a].pts[start0 + 1];
        let p10 = strings[b].pts[start1];
        let p11 = strings[b].pts[start1 + 1];
        li.compute_intersection(&p00, &p01, &p10, &p11);
        if li.has_intersection() && li.is_interior_intersection() {
            for i in 0..li.intersection_num() {
                found.push(li.int_pt[i]);
            }
            for i in 0..li.intersection_num() {
                let p = li.int_pt[i];
                strings[a].add_intersection(p, start0);
            }
            for i in 0..li.intersection_num() {
                let p = li.int_pt[i];
                strings[b].add_intersection(p, start1);
            }
        }
        return;
    }
    let overlaps = env_intersects_seg(
        &strings[a].pts[start0],
        &strings[a].pts[end0],
        &strings[b].pts[start1],
        &strings[b].pts[end1],
    );
    if !overlaps {
        return;
    }
    let mid0 = (start0 + end0) / 2;
    let mid1 = (start1 + end1) / 2;
    if start0 < mid0 {
        if start1 < mid1 {
            compute_overlaps(strings, a, start0, mid0, b, start1, mid1, li, found);
        }
        if mid1 < end1 {
            compute_overlaps(strings, a, start0, mid0, b, mid1, end1, li, found);
        }
    }
    if mid0 < end0 {
        if start1 < mid1 {
            compute_overlaps(strings, a, mid0, end0, b, start1, mid1, li, found);
        }
        if mid1 < end1 {
            compute_overlaps(strings, a, mid0, end0, b, mid1, end1, li, found);
        }
    }
}

/// `new GeometryNoder(new PrecisionModel(scale)).node(lines)`: the lines
/// noded by snap rounding, as line strings of at least two points.
pub fn snap_round_node(lines: &[Vec<Coord>], scale: f64) -> JtsResult<Vec<Vec<Coord>>> {
    let pm = PrecisionModel::fixed(scale);
    let scale = pm.scale;
    if scale <= 0.0 {
        return Err(JtsError::Other("Scale factor must be non-zero".into()));
    }
    let mut li = LineIntersector::new(Some(pm));
    let mut strings: Vec<NodedString> = lines.iter().map(|l| NodedString::new(l.clone())).collect();
    if strings.iter().any(|s| s.pts.is_empty()) {
        return Err(JtsError::Other("empty line string".into()));
    }
    let chains = build_chains(&strings);
    // findInteriorIntersections: each pair of chains with overlapping
    // envelopes, once (MCIndexNoder: test chain id > query chain id).
    let mut found: Vec<Coord> = Vec::new();
    for (qi, q) in chains.iter().enumerate() {
        let q_env = Envelope::of_points(
            &strings[q.string].pts[q.start],
            &strings[q.string].pts[q.end],
        );
        for t in chains.iter().skip(qi + 1) {
            let t_env = Envelope::of_points(
                &strings[t.string].pts[t.start],
                &strings[t.string].pts[t.end],
            );
            if !q_env.intersects(&t_env) {
                continue;
            }
            super::cancel::tick()?;
            compute_overlaps(
                &mut strings,
                q.string,
                q.start,
                q.end,
                t.string,
                t.start,
                t.end,
                &mut li,
                &mut found,
            );
        }
    }
    let chain_index = ChainIndex::new(chains, &strings);
    let mut found_chains: Vec<usize> = Vec::new();
    // computeIntersectionSnaps
    for p in &found {
        let hp = HotPixel::new(*p, scale);
        snap_hot_pixel(
            &hp,
            None,
            &chain_index,
            &mut found_chains,
            &mut strings,
            &mut li,
        )?;
    }
    // computeVertexSnaps
    for si in 0..strings.len() {
        for i in 0..strings[si].pts.len() {
            let p = strings[si].pts[i];
            let hp = HotPixel::new(p, scale);
            if snap_hot_pixel(
                &hp,
                Some((si, i)),
                &chain_index,
                &mut found_chains,
                &mut strings,
                &mut li,
            )? {
                strings[si].add_intersection(p, i);
            }
        }
    }
    let mut out: Vec<Vec<Coord>> = Vec::new();
    for s in strings.iter_mut() {
        s.split(&mut out);
    }
    Ok(out.into_iter().filter(|l| l.len() >= 2).collect())
}

#[cfg(test)]
mod tests {
    use super::super::algorithm::COLLINEAR_INTERSECTION;
    use super::*;

    /// `HotPixel.intersects` as it was before issue #277: every side of
    /// the pixel through the line intersector.
    fn intersects_reference(
        hp: &HotPixel,
        li: &mut LineIntersector,
        p0: &Coord,
        p1: &Coord,
    ) -> bool {
        let (p0, p1) = if hp.scale == 1.0 {
            (*p0, *p1)
        } else {
            (
                Coord::new(js_round(p0.x * hp.scale), js_round(p0.y * hp.scale)),
                Coord::new(js_round(p1.x * hp.scale), js_round(p1.y * hp.scale)),
            )
        };
        let (p0, p1) = (&p0, &p1);
        let seg_minx = js_min(p0.x, p1.x);
        let seg_maxx = js_max(p0.x, p1.x);
        let seg_miny = js_min(p0.y, p1.y);
        let seg_maxy = js_max(p0.y, p1.y);
        let outside =
            hp.maxx < seg_minx || hp.minx > seg_maxx || hp.maxy < seg_miny || hp.miny > seg_maxy;
        if outside {
            return false;
        }
        let mut intersects_left = false;
        let mut intersects_bottom = false;
        li.compute_intersection(p0, p1, &hp.corner[0], &hp.corner[1]);
        if li.is_proper() {
            return true;
        }
        li.compute_intersection(p0, p1, &hp.corner[1], &hp.corner[2]);
        if li.is_proper() {
            return true;
        }
        if li.has_intersection() {
            intersects_left = true;
        }
        li.compute_intersection(p0, p1, &hp.corner[2], &hp.corner[3]);
        if li.is_proper() {
            return true;
        }
        if li.has_intersection() {
            intersects_bottom = true;
        }
        li.compute_intersection(p0, p1, &hp.corner[3], &hp.corner[0]);
        if li.is_proper() {
            return true;
        }
        if intersects_left && intersects_bottom {
            return true;
        }
        if *p0 == hp.pt {
            return true;
        }
        if *p1 == hp.pt {
            return true;
        }
        false
    }

    /// Everything the intersector holds, as bits (NaN included).
    fn state(li: &LineIntersector) -> [u64; 14] {
        let c = |p: &Coord| [p.x.to_bits(), p.y.to_bits()];
        let mut out = [0u64; 14];
        out[0] = li.result as u64;
        out[1] = li.is_proper() as u64;
        let points = [
            li.int_pt[0],
            li.int_pt[1],
            li.input[0][0],
            li.input[0][1],
            li.input[1][0],
            li.input[1][1],
        ];
        for (k, p) in points.iter().enumerate() {
            let [x, y] = c(p);
            out[2 + 2 * k] = x;
            out[3 + 2 * k] = y;
        }
        out
    }

    /// The pixel test with each corner's side asked once gives the answer
    /// of the test through four intersector calls, and leaves the
    /// intersector in the same state, over 400 000 segments: at random,
    /// on the pixel's own grid (along its sides, through and ending on its
    /// corners and centre), of no length, a hair off a corner, far away,
    /// with NaN and infinite coordinates, and with pixels that collapse
    /// (coordinates too large for a half) or are not on a grid (scale 1).
    #[test]
    fn the_pixel_test_is_the_one_through_four_intersector_calls() {
        let mut seed = 277u64;
        let mut next = move || {
            seed = seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            ((seed >> 11) as f64) / ((1u64 << 53) as f64)
        };
        let special = [
            f64::NAN,
            f64::INFINITY,
            f64::NEG_INFINITY,
            0.0,
            -0.0,
            5e-324,
            -5e-324,
            1e-300,
            1e300,
            -1e300,
            f64::MAX,
            9007199254740992.0,
            4503599627370496.5,
        ];
        let scales = [1.0, 1e7, 2.0, 0.5, 1.0, 1e7, 3.0, 1e-3];
        let mut li_new = LineIntersector::new(Some(PrecisionModel::fixed(1e7)));
        let mut li_old = li_new.clone();
        let (mut cases, mut hits, mut reached, mut along) = (0u32, 0u32, 0u32, 0u32);
        for k in 0..40_000usize {
            let scale = scales[k % scales.len()];
            // the pixel's point, in scaled units: whole, or anything for
            // scale 1 (there it is not rounded)
            let (cx, cy) = match (k / 8) % 6 {
                0 => (0.0, 0.0),
                1 => (
                    (next() * 200.0 - 100.0).floor(),
                    (next() * 200.0 - 100.0).floor(),
                ),
                2 => (next() * 200.0 - 100.0, next() * 200.0 - 100.0),
                3 => ((next() * 2e9).floor(), -(next() * 2e9).floor()),
                4 => (9007199254740992.0 * (1.0 + (next() * 4.0).floor()), 3.0),
                _ => (
                    special[(next() * special.len() as f64) as usize],
                    (next() * 10.0).floor(),
                ),
            };
            let hp = HotPixel::new(Coord::new(cx / scale, cy / scale), scale);
            // (the scaled point the pixel got: the segments are placed
            // about it)
            let (px, py) = (hp.pt.x, hp.pt.y);
            for family in 0..10usize {
                let half = |r: f64| (r * 9.0).floor() / 2.0 - 2.0;
                let (a, b): ([f64; 2], [f64; 2]) = match family {
                    // anywhere within a few pixels
                    0 => (
                        [px + next() * 6.0 - 3.0, py + next() * 6.0 - 3.0],
                        [px + next() * 6.0 - 3.0, py + next() * 6.0 - 3.0],
                    ),
                    // on the grid of halves: along the sides, through and
                    // on the corners and the centre
                    1 | 2 => (
                        [px + half(next()), py + half(next())],
                        [px + half(next()), py + half(next())],
                    ),
                    // no length
                    3 => {
                        let p = if next() < 0.5 {
                            [px + half(next()), py + half(next())]
                        } else {
                            [px + next() * 2.0 - 1.0, py + next() * 2.0 - 1.0]
                        };
                        (p, p)
                    }
                    // through a corner or a hair beside it
                    4 | 5 => {
                        let c = hp.corner[(next() * 4.0) as usize];
                        let hair = |v: f64, r: f64| {
                            if r < 0.25 {
                                f64::from_bits(v.to_bits().wrapping_add(1))
                            } else if r < 0.5 {
                                f64::from_bits(v.to_bits().wrapping_sub(1))
                            } else {
                                v
                            }
                        };
                        let (dx, dy) = (next() * 8.0 - 4.0, next() * 8.0 - 4.0);
                        let (t0, t1) = if family == 4 {
                            (next() * 3.0, next() * 3.0)
                        } else {
                            ((next() * 4.0).floor(), (next() * 4.0).floor())
                        };
                        (
                            [hair(c.x - t0 * dx, next()), hair(c.y - t0 * dy, next())],
                            [hair(c.x + t1 * dx, next()), hair(c.y + t1 * dy, next())],
                        )
                    }
                    // a long line passing at a distance, or not
                    6 | 7 => {
                        let off = if family == 6 {
                            next() * 2000.0 - 1000.0
                        } else {
                            next() * 4.0 - 2.0
                        };
                        let slope = next() * 2.0 - 1.0;
                        (
                            [px - 1e6, py + off - 1e6 * slope],
                            [px + 1e6 * next(), py + off + 1e6 * slope * next()],
                        )
                    }
                    // one special coordinate
                    8 => {
                        let mut v = [
                            px + half(next()),
                            py + half(next()),
                            px + next() * 4.0 - 2.0,
                            py + next() * 4.0 - 2.0,
                        ];
                        v[(next() * 4.0) as usize] =
                            special[(next() * special.len() as f64) as usize];
                        ([v[0], v[1]], [v[2], v[3]])
                    }
                    // an end on the pixel's point or on a corner
                    _ => {
                        let c = if next() < 0.5 {
                            hp.pt
                        } else {
                            hp.corner[(next() * 4.0) as usize]
                        };
                        let other = [px + next() * 6.0 - 3.0, py + next() * 6.0 - 3.0];
                        if next() < 0.5 {
                            ([c.x, c.y], other)
                        } else {
                            (other, [c.x, c.y])
                        }
                    }
                };
                // back to model units (for scale 1, 2 and 0.5 exactly)
                let p0 = Coord::new(a[0] / scale, a[1] / scale);
                let p1 = Coord::new(b[0] / scale, b[1] / scale);
                let before = state(&li_new);
                let new = hp.intersects(&mut li_new, &p0, &p1);
                let old = intersects_reference(&hp, &mut li_old, &p0, &p1);
                assert_eq!(
                    new, old,
                    "pixel {:?} scale {scale}, {p0:?} to {p1:?}",
                    hp.pt
                );
                assert_eq!(
                    state(&li_new),
                    state(&li_old),
                    "pixel {:?} scale {scale}, {p0:?} to {p1:?}",
                    hp.pt
                );
                cases += 1;
                hits += new as u32;
                reached += (state(&li_new) != before) as u32;
                along +=
                    (state(&li_new) != before && li_new.result == COLLINEAR_INTERSECTION) as u32;
            }
        }
        // the cases are of the kinds meant: through the pixel and not,
        // most past the envelope test, many along a side of the pixel
        assert_eq!(cases, 400_000);
        assert!(hits > 100_000 && cases - hits > 100_000, "{hits}");
        assert!(reached > 200_000, "{reached}");
        assert!(along > 20_000, "{along}");
    }
}
