//! A static index of envelopes for the question "which of these envelopes
//! intersect this one". It is not part of jsts: the ported algorithms ask
//! that question by scanning every candidate, which is quadratic in the
//! number of segments (cubic in the number of mutually crossing lines).
//! The index only leaves out candidates whose envelope does not intersect
//! the query (`Envelope.intersects`), which the callers skip anyway, so
//! what they compute, and in which order, does not change.
//!
//! A binary tree of bounding boxes, split at the median of the centres
//! along the longer side. An envelope with a NaN bound has no order and
//! cannot be indexed: `EnvelopeIndex::new` returns those items separately,
//! and the caller treats them as candidates of every query.

use super::algorithm::Envelope;

const LEAF_SIZE: usize = 8;

struct IndexNode {
    bounds: Envelope,
    /// The node's items: `items[start..end]`.
    start: usize,
    end: usize,
    /// The two children (indices into `nodes`), or `None` for a leaf.
    children: Option<(usize, usize)>,
}

pub struct EnvelopeIndex {
    envelopes: Vec<Envelope>,
    items: Vec<usize>,
    nodes: Vec<IndexNode>,
}

/// True when a bound of the envelope is NaN.
pub fn has_nan(e: &Envelope) -> bool {
    e.minx.is_nan() || e.maxx.is_nan() || e.miny.is_nan() || e.maxy.is_nan()
}

impl EnvelopeIndex {
    /// The index of the envelopes (items are their positions in the list),
    /// and the items left out of it because a bound is NaN, in ascending
    /// order.
    pub fn new(envelopes: Vec<Envelope>) -> (EnvelopeIndex, Vec<usize>) {
        let (items, nan): (Vec<usize>, Vec<usize>) =
            (0..envelopes.len()).partition(|&i| !has_nan(&envelopes[i]));
        let mut index = EnvelopeIndex {
            envelopes,
            items,
            nodes: Vec::new(),
        };
        if !index.items.is_empty() {
            index.build(0, index.items.len());
        }
        (index, nan)
    }

    /// The envelope of an item.
    pub fn envelope(&self, item: usize) -> &Envelope {
        &self.envelopes[item]
    }

    /// Builds the node of `items[start..end]` and returns its position.
    fn build(&mut self, start: usize, end: usize) -> usize {
        let mut bounds = self.envelopes[self.items[start]];
        for &i in &self.items[start + 1..end] {
            bounds.expand_to_include_env(&self.envelopes[i]);
        }
        let node = self.nodes.len();
        self.nodes.push(IndexNode {
            bounds,
            start,
            end,
            children: None,
        });
        if end - start > LEAF_SIZE {
            let by_x = bounds.maxx - bounds.minx >= bounds.maxy - bounds.miny;
            let envelopes = &self.envelopes;
            let centre = |i: usize| {
                let e = &envelopes[i];
                if by_x {
                    e.minx + e.maxx
                } else {
                    e.miny + e.maxy
                }
            };
            let mid = (end - start) / 2;
            self.items[start..end]
                .select_nth_unstable_by(mid, |&a, &b| centre(a).total_cmp(&centre(b)));
            let left = self.build(start, start + mid);
            let right = self.build(start + mid, end);
            self.nodes[node].children = Some((left, right));
        }
        node
    }

    /// Adds to `out` every indexed item whose envelope intersects `search`
    /// (which must not have a NaN bound), in no particular order.
    pub fn query(&self, search: &Envelope, out: &mut Vec<usize>) {
        if self.nodes.is_empty() {
            return;
        }
        let mut stack: Vec<usize> = vec![0];
        while let Some(n) = stack.pop() {
            let node = &self.nodes[n];
            if !node.bounds.intersects(search) {
                continue;
            }
            match node.children {
                Some((left, right)) => {
                    stack.push(left);
                    stack.push(right);
                }
                None => out.extend(
                    self.items[node.start..node.end]
                        .iter()
                        .copied()
                        .filter(|&i| self.envelopes[i].intersects(search)),
                ),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A small deterministic generator (a linear congruential one).
    fn next(state: &mut u64) -> f64 {
        *state = state
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        ((*state >> 11) as f64) / ((1u64 << 53) as f64)
    }

    #[test]
    fn a_query_gives_the_envelopes_a_scan_finds() {
        let mut state = 7u64;
        for trial in 0..200 {
            let n = 1 + (next(&mut state) * 300.0) as usize;
            let mut envelopes: Vec<Envelope> = (0..n)
                .map(|_| {
                    // whole numbers, so that many bounds are equal and touch
                    let x = (next(&mut state) * 40.0).floor();
                    let y = (next(&mut state) * 40.0).floor();
                    let w = (next(&mut state) * 6.0).floor();
                    let h = (next(&mut state) * 6.0).floor();
                    Envelope {
                        minx: x,
                        maxx: x + w,
                        miny: y,
                        maxy: y + h,
                    }
                })
                .collect();
            if trial % 3 == 0 {
                envelopes[n / 2].miny = f64::NAN;
                envelopes[0].maxx = f64::INFINITY;
            }
            let (index, nan) = EnvelopeIndex::new(envelopes.clone());
            let expected_nan: Vec<usize> = (0..n).filter(|&i| has_nan(&envelopes[i])).collect();
            assert_eq!(nan, expected_nan);
            for q in envelopes.iter().filter(|e| !has_nan(e)) {
                let mut found = Vec::new();
                index.query(q, &mut found);
                found.sort();
                let expected: Vec<usize> = (0..n)
                    .filter(|&i| !has_nan(&envelopes[i]) && envelopes[i].intersects(q))
                    .collect();
                assert_eq!(found, expected, "trial {trial}");
            }
        }
    }
}
