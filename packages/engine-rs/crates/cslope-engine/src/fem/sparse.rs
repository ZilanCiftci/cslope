//! Port of packages/engine/src/fem/sparse.ts.
//!
//! Sparse symmetric positive definite systems: nested dissection ordering
//! and sparse Cholesky factorisation.
//!
//! The nodes are ordered by geometric nested dissection (George 1973, SIAM
//! J. Numer. Anal. 10, 345–363; George & Liu, Computer Solution of Large
//! Sparse Positive Definite Systems, 1981, ch. 8): the mesh is split at the
//! median of its longer extent, the nodes of one half that touch the other
//! form the separator and are numbered last, and both halves are split in
//! turn. On a two-dimensional mesh the factor then holds O(n log n) entries
//! instead of the O(n^1.5) of a banded (envelope) ordering, and the
//! substitutions, which the viscoplastic iteration repeats thousands of
//! times, cost in proportion.
//!
//! The elimination tree gives the pattern of L, computed once (symbolic
//! analysis; Davis, Direct Methods for Sparse Linear Systems, SIAM 2006,
//! ch. 4) and shared by every matrix of the same pattern.
//!
//! The factorisation is the left-looking supernodal Cholesky of Davis,
//! Rajamanickam & Sid-Lakhdar, A survey of direct methods for sparse linear
//! systems, Acta Numerica 25 (2016), 383–566, § 9.1. A run of columns of L
//! with the same rows below them is a supernode (after Liu, Ng & Peyton
//! 1993, SIAM J. Matrix Anal. Appl. 14(1), 242–252), held as one dense
//! panel. Each panel in turn starts from the entries of A, takes the
//! product L Lᵀ of every earlier supernode with rows in its columns, and is
//! factorised as a dense matrix. The product is formed densely and added at
//! the places its rows have in the panel (the relative indices, looked up in
//! an array over all rows: Karsavuran, Ng, Peyton & Peyton 2024,
//! arXiv:2409.13090, § 2.1). The substitutions run over the same panels.
//! The inner loops then go through consecutive numbers instead of an index
//! per entry. They take four columns of a panel at a time, and the product
//! two of its own columns: fewer passes over the same numbers, with the
//! additions of each entry in one fixed order (the tests write it out).
//!
//! The separator of a split is the minimum vertex cover of the bipartite
//! graph of the edges that cross it (König's theorem; the vertex separator
//! from an edge separator of Pothen, Simon & Liou 1990, SIAM J. Matrix Anal.
//! Appl. 11(3), 430–452), found by a maximum matching with augmenting paths
//! (Kuhn 1955, Nav. Res. Logist. Q. 2, 83–97).
//!
//! A matrix with an upper triangle of its own (`unsymmetric`, the tangent
//! of non-associated plasticity) is factorised A = L U without pivoting on
//! the same symbolic structure (the pattern of A is symmetric, so U has the
//! pattern of Lᵀ), entry by entry: row k of L and column k of U are the two
//! triangular solves of the up-looking method (Davis 2006, § 6.1 for the
//! left-looking form of the same recurrence).
//!
//! Implementation choices: both coordinate directions are tried and the
//! smaller separator kept, and parts of at most 8 nodes are not split
//! (measured 2026-10-29 on V055, V056, V063, V068: 30 % fewer entries in L
//! and half the work of the factorisation of the earlier choice, the longer
//! extent, the smaller boundary layer and parts of 32 nodes). Supernodes
//! are not merged at the price of stored zeros (relaxed supernodes): it
//! saved 10 % of the instructions of a substitution on V055, with no
//! measurable gain in time (2026-12-25).
//!
//! Rust notes: the symbolic factorisation is shared through an `Arc`
//! (`empty_copy`); the work arrays of `factor`, which TypeScript keeps on
//! the shared symbolic object, are allocated per factorisation. The
//! augmenting path search of the matching is iterative (an explicit stack
//! in the order of the TypeScript recursion), so that a long path cannot
//! overflow the WebAssembly stack.

// (index loops as in the TypeScript, for a line-by-line port)
#![allow(clippy::needless_range_loop)]

use crate::error::{EngineError, Result};
use crate::js;
use std::ops::Range;
use std::sync::Arc;

/// Size below which a part is not split further.
const LEAF: usize = 8;

/// The halves of a split and the separator between them.
struct Split {
    left: Vec<usize>,
    right: Vec<usize>,
    sep: Vec<usize>,
}

/// Nested dissection order of the nodes of a graph with node coordinates.
/// Returns `perm[k]` = node placed k-th.
pub fn nested_dissection(x: &[f64], y: &[f64], adj: &[Vec<usize>]) -> Vec<usize> {
    let n = adj.len();
    let mut nd = Dissection {
        adj,
        out: Vec::with_capacity(n),
        label: vec![0; n],
        local: vec![-1; n],
        stamp: 0,
    };
    let all: Vec<usize> = (0..n).collect();
    nd.split(&all, x, y);
    nd.out
}

struct Dissection<'a> {
    adj: &'a [Vec<usize>],
    out: Vec<usize>,
    label: Vec<i32>,
    local: Vec<i32>,
    stamp: i32,
}

impl Dissection<'_> {
    // Split `nodes` at the median of coordinate c: the two halves and a
    // vertex separator between them, the minimum vertex cover of the
    // bipartite graph of the edges that cross the split.
    fn try_split(&mut self, nodes: &[usize], c: &[f64]) -> Split {
        let mut sorted = nodes.to_vec();
        // (c[a] − c[b] || a − b: equal coordinates in the order of the index)
        js::array::sort_by_number_then(&mut sorted, |&i| c[i], |&i| i);
        let mid = sorted.len() >> 1;
        let left = sorted[..mid].to_vec();
        let right = sorted[mid..].to_vec();
        self.stamp += 1;
        let l_l = self.stamp;
        self.stamp += 1;
        let l_r = self.stamp;
        for &v in &left {
            self.label[v] = l_l;
        }
        for &v in &right {
            self.label[v] = l_r;
        }
        let b_l: Vec<usize> = left
            .iter()
            .copied()
            .filter(|&v| self.adj[v].iter().any(|&w| self.label[w] == l_r))
            .collect();
        let b_r: Vec<usize> = right
            .iter()
            .copied()
            .filter(|&v| self.adj[v].iter().any(|&w| self.label[w] == l_l))
            .collect();
        let sep = self.minimum_cover(&b_l, &b_r, l_r);
        Split { left, right, sep }
    }

    // König's theorem: a maximum matching of the crossing edges (augmenting
    // paths), then the cover (L \ Z) ∪ (R ∩ Z), Z the vertices reachable
    // from unmatched left vertices by alternating paths.
    fn minimum_cover(&mut self, b_l: &[usize], b_r: &[usize], l_r: i32) -> Vec<usize> {
        for (j, &v) in b_r.iter().enumerate() {
            self.local[v] = j as i32;
        }
        let nbr: Vec<Vec<usize>> = b_l
            .iter()
            .map(|&v| {
                let mut r = Vec::new();
                for &w in &self.adj[v] {
                    if self.label[w] == l_r && self.local[w] >= 0 {
                        r.push(self.local[w] as usize);
                    }
                }
                r
            })
            .collect();
        let mut match_r = vec![-1i64; b_r.len()];
        let mut match_l = vec![-1i64; b_l.len()];
        let mut seen = vec![-1i64; b_r.len()];
        // Augmenting path from left vertex `root` (depth first, the order of
        // the recursive search): a stack of (u, next neighbour to try).
        let mut stack: Vec<(usize, usize)> = Vec::new();
        for root in 0..b_l.len() {
            let round = root as i64;
            stack.clear();
            stack.push((root, 0));
            'search: while let Some(&mut (u, ref mut pos)) = stack.last_mut() {
                while *pos < nbr[u].len() {
                    let j = nbr[u][*pos];
                    *pos += 1;
                    if seen[j] == round {
                        continue;
                    }
                    seen[j] = round;
                    if match_r[j] < 0 {
                        // The path ends: match every vertex on it, innermost first.
                        match_r[j] = u as i64;
                        match_l[u] = j as i64;
                        stack.pop();
                        while let Some((u2, pos2)) = stack.pop() {
                            let j2 = nbr[u2][pos2 - 1];
                            match_r[j2] = u2 as i64;
                            match_l[u2] = j2 as i64;
                        }
                        break 'search;
                    }
                    stack.push((match_r[j] as usize, 0));
                    continue 'search;
                }
                stack.pop();
            }
        }
        let mut z_l = vec![false; b_l.len()];
        let mut z_r = vec![false; b_r.len()];
        let mut st: Vec<usize> = Vec::new();
        for i in 0..b_l.len() {
            if match_l[i] < 0 {
                z_l[i] = true;
                st.push(i);
            }
        }
        while let Some(u) = st.pop() {
            for &j in &nbr[u] {
                if z_r[j] {
                    continue;
                }
                z_r[j] = true;
                let m = match_r[j];
                if m >= 0 && !z_l[m as usize] {
                    z_l[m as usize] = true;
                    st.push(m as usize);
                }
            }
        }
        for &v in b_r {
            self.local[v] = -1;
        }
        let mut cover = Vec::new();
        for (i, &v) in b_l.iter().enumerate() {
            if !z_l[i] {
                cover.push(v);
            }
        }
        for (j, &v) in b_r.iter().enumerate() {
            if z_r[j] {
                cover.push(v);
            }
        }
        cover
    }

    fn split(&mut self, nodes: &[usize], x: &[f64], y: &[f64]) {
        if nodes.len() <= LEAF {
            self.out.extend_from_slice(nodes);
            return;
        }
        let mut best: Option<Split> = None;
        for c in [x, y] {
            let r = self.try_split(nodes, c);
            if best.as_ref().is_none_or(|b| r.sep.len() < b.sep.len()) {
                best = Some(r);
            }
        }
        let Split { left, right, sep } = best.expect("a split was tried");
        self.stamp += 1;
        let l_s = self.stamp;
        for &v in &sep {
            self.label[v] = l_s;
        }
        let a: Vec<usize> = left
            .iter()
            .copied()
            .filter(|&v| self.label[v] != l_s)
            .collect();
        let b: Vec<usize> = right
            .iter()
            .copied()
            .filter(|&v| self.label[v] != l_s)
            .collect();
        if a.len() == nodes.len() || b.len() == nodes.len() {
            self.out.extend_from_slice(nodes);
            return;
        }
        self.split(&a, x, y);
        self.split(&b, x, y);
        self.out.extend_from_slice(&sep);
    }
}

/// Adjacency of the nodes of a T6 mesh (nodes of a common element), each
/// node's neighbours in the order first met (the insertion order of the
/// TypeScript `Set`).
pub fn node_graph(el: &[usize], ne: usize, nn: usize) -> Vec<Vec<usize>> {
    let mut nbr: Vec<Vec<usize>> = vec![Vec::new(); nn];
    for e in 0..ne {
        for a in 0..6 {
            for b in 0..6 {
                if a != b {
                    let list = &mut nbr[el[6 * e + a]];
                    let w = el[6 * e + b];
                    if !list.contains(&w) {
                        list.push(w);
                    }
                }
            }
        }
    }
    nbr
}

/// Pattern and symbolic factorisation, shared by matrices of the same structure.
#[derive(Debug)]
struct Symbolic {
    n: usize,
    /// Lower triangle of A by rows: columns row_cols[row_ptr[i] … row_ptr[i+1]) ascending, the diagonal last.
    row_ptr: Vec<usize>,
    row_cols: Vec<usize>,
    /// L by columns: rows li[lp[j] … lp[j+1]) ascending, the diagonal first.
    lp: Vec<usize>,
    li: Vec<usize>,
    /// Parent in the elimination tree, −1 at a root.
    parent: Vec<i64>,
    /// Supernodes of L, in the order of their columns.
    supernodes: Vec<Supernode>,
    /// Position in the panels of each entry of the lower triangle of A.
    a_pos: Vec<usize>,
    /// The supernodes' rows below their diagonal blocks, one after the other.
    below: Vec<u32>,
    /// The most rows below a supernode, and the most columns in one.
    max_below: usize,
    max_columns: usize,
}

/// A run of columns of L with the same rows below them. Its panel holds them
/// one after the other, each with the rows of the first (its own columns,
/// then the rows below); the entries above the diagonal are not used.
#[derive(Debug)]
struct Supernode {
    first: usize,
    columns: usize,
    /// Start of the panel in the values of L.
    panel: usize,
    /// Its rows below the diagonal block, in `Symbolic::below`.
    below: Range<usize>,
    updates: Vec<Update>,
}

/// An update of a supernode by an earlier one, `from`, whose rows
/// [start, end) lie in the updated supernode's columns.
#[derive(Debug)]
struct Update {
    from: usize,
    start: usize,
    end: usize,
}

impl Symbolic {
    /// Rows of a supernode's panel, ascending.
    fn rows(&self, s: &Supernode) -> &[usize] {
        &self.li[self.lp[s.first]..self.lp[s.first + 1]]
    }

    /// Place of a supernode's panel in the values of L.
    fn panel(&self, s: &Supernode) -> Range<usize> {
        s.panel..s.panel + s.columns * self.rows(s).len()
    }

    /// Finds the supernodes, their updates and the places of A's entries.
    fn find_supernodes(&mut self) {
        let (n, lp) = (self.n, &self.lp);
        let mut of = vec![0; n];
        for j in 0..n {
            // Columns j − 1 and j have the same rows below when j is the
            // parent of j − 1 and holds one entry less.
            let count = lp[j + 1] - lp[j];
            match self.supernodes.last_mut() {
                Some(s) if self.parent[j - 1] == j as i64 && lp[j] - lp[j - 1] == count + 1 => {
                    s.columns += 1;
                }
                _ => self.supernodes.push(Supernode {
                    first: j,
                    columns: 1,
                    panel: 0,
                    below: 0..0,
                    updates: Vec::new(),
                }),
            }
            of[j] = self.supernodes.len() - 1;
        }
        let mut panel = 0;
        for from in 0..self.supernodes.len() {
            self.supernodes[from].panel = panel;
            let s = &self.supernodes[from];
            panel = self.panel(s).end;
            let mut start = s.columns;
            let rows = &self.li[lp[s.first]..lp[s.first + 1]];
            let at = self.below.len();
            self.below.extend(rows[start..].iter().map(|&r| r as u32));
            self.max_below = self.max_below.max(rows.len() - start);
            self.max_columns = self.max_columns.max(start);
            self.supernodes[from].below = at..self.below.len();
            while start < rows.len() {
                let to = &mut self.supernodes[of[rows[start]]];
                let next = to.first + to.columns;
                let end = start + rows[start..].partition_point(|&r| r < next);
                to.updates.push(Update { from, start, end });
                start = end;
            }
        }
        for i in 0..n {
            for &j in &self.row_cols[self.row_ptr[i]..self.row_ptr[i + 1]] {
                let s = &self.supernodes[of[j]];
                let rows = self.rows(s);
                let place = rows.partition_point(|&r| r < i);
                self.a_pos
                    .push(s.panel + (j - s.first) * rows.len() + place);
            }
        }
    }

    /// Cholesky factorisation of the matrix with the values `a` into the
    /// panels `lx`; the first equation whose pivot is not positive, if any.
    fn factor(&self, a: &[f64], lx: &mut [f64]) -> std::result::Result<(), usize> {
        lx.fill(0.0);
        for (&p, &v) in self.a_pos.iter().zip(a) {
            lx[p] = v;
        }
        // place of each row in the panel at hand
        let mut place = vec![0; self.n];
        let mut product: Vec<f64> = Vec::new();
        for s in &self.supernodes {
            let rows = self.rows(s);
            for (k, &r) in rows.iter().enumerate() {
                place[r] = k;
            }
            let (before, rest) = lx.split_at_mut(s.panel);
            let panel = &mut rest[..s.columns * rows.len()];
            for u in &s.updates {
                let from = &self.supernodes[u.from];
                let from_rows = self.rows(from);
                let m = from_rows.len() - u.start;
                product.clear();
                product.resize(m * (u.end - u.start), 0.0);
                subtract_product(
                    &before[self.panel(from)],
                    from_rows.len(),
                    u.start,
                    &mut product,
                );
                let from_rows = &from_rows[u.start..];
                for (j, col) in product.chunks_exact(m).enumerate() {
                    let to = &mut panel[place[from_rows[j]] * rows.len()..][..rows.len()];
                    for (&r, &v) in from_rows[j..].iter().zip(&col[j..]) {
                        to[place[r]] += v;
                    }
                }
            }
            factor_panel(panel, rows.len()).map_err(|j| s.first + j)?;
        }
        Ok(())
    }

    /// Solves L Lᵀ x = b in place with the panels `lx`. Each supernode's
    /// dense triangle is solved two columns at a time, apart from the rows
    /// below it, which are taken four columns at a time.
    fn solve(&self, lx: &[f64], b: &mut [f64]) {
        // the part of the rows below a supernode, side by side, and their
        // products with its columns
        let mut w = vec![0.0; self.max_below];
        let mut sums = vec![0.0; self.max_columns];
        for s in &self.supernodes {
            let columns = s.columns;
            let below = &self.below[s.below.clone()];
            let height = columns + below.len();
            let panel = &lx[s.panel..s.panel + columns * height];
            let x = &mut b[s.first..s.first + columns];
            let mut j = 0;
            while j + 2 <= columns {
                let (l0, l1) = (
                    &panel[j * height..][..columns],
                    &panel[(j + 1) * height..][..columns],
                );
                let x0 = x[j] / l0[j];
                let x1 = (x[j + 1] - l0[j + 1] * x0) / l1[j + 1];
                x[j] = x0;
                x[j + 1] = x1;
                for i in j + 2..columns {
                    x[i] -= l0[i] * x0 + l1[i] * x1;
                }
                j += 2;
            }
            if j < columns {
                x[j] /= panel[j * height + j];
            }
            if below.is_empty() {
                continue;
            }
            let w = &mut w[..below.len()];
            w.fill(0.0);
            let col = |j: usize| &panel[j * height + columns..(j + 1) * height];
            let mut j = 0;
            while j + 4 <= columns {
                add4(
                    w,
                    col(j),
                    col(j + 1),
                    col(j + 2),
                    col(j + 3),
                    [x[j], x[j + 1], x[j + 2], x[j + 3]],
                );
                j += 4;
            }
            if j + 2 <= columns {
                let (x0, x1) = (x[j], x[j + 1]);
                for ((v, a0), a1) in w.iter_mut().zip(col(j)).zip(col(j + 1)) {
                    *v += a0 * x0 + a1 * x1;
                }
                j += 2;
            }
            if j < columns {
                let x0 = x[j];
                for (v, a) in w.iter_mut().zip(col(j)) {
                    *v += a * x0;
                }
            }
            for (&r, v) in below.iter().zip(&*w) {
                b[r as usize] -= v;
            }
        }
        for s in self.supernodes.iter().rev() {
            let columns = s.columns;
            let below = &self.below[s.below.clone()];
            let height = columns + below.len();
            let panel = &lx[s.panel..s.panel + columns * height];
            let w = &mut w[..below.len()];
            for (v, &r) in w.iter_mut().zip(below) {
                *v = b[r as usize];
            }
            let sums = &mut sums[..columns];
            let col = |j: usize| &panel[j * height + columns..(j + 1) * height];
            let mut j = 0;
            while j + 4 <= columns {
                sums[j..j + 4].copy_from_slice(&dot4(
                    w,
                    col(j),
                    col(j + 1),
                    col(j + 2),
                    col(j + 3),
                ));
                j += 4;
            }
            if j + 2 <= columns {
                sums[j..j + 2].copy_from_slice(&dot2(w, col(j), col(j + 1)));
                j += 2;
            }
            if j < columns {
                let mut sum = 0.0;
                for (v, a) in w.iter().zip(col(j)) {
                    sum += a * v;
                }
                sums[j] = sum;
            }
            let x = &mut b[s.first..s.first + columns];
            let mut j = columns;
            if columns % 2 == 1 {
                j -= 1;
                x[j] = (x[j] - sums[j]) / panel[j * height + j];
            }
            while j > 0 {
                j -= 2;
                let (l0, l1) = (
                    &panel[j * height..][..columns],
                    &panel[(j + 1) * height..][..columns],
                );
                let (mut sum0, mut sum1) = (sums[j], sums[j + 1]);
                for i in j + 2..columns {
                    sum0 += l0[i] * x[i];
                    sum1 += l1[i] * x[i];
                }
                x[j + 1] = (x[j + 1] - sum1) / l1[j + 1];
                x[j] = (x[j] - sum0 - l0[j + 1] * x[j + 1]) / l0[j];
            }
        }
    }
}

/// Two numbers side by side, which the compiler keeps in one register.
type V2 = [f64; 2];

/// s + a b, each number on its own.
#[inline(always)]
fn madd(s: V2, a: V2, b: V2) -> V2 {
    [s[0] + a[0] * b[0], s[1] + a[1] * b[1]]
}

/// w += A x for four columns of A, added two at a time.
fn add4(w: &mut [f64], a0: &[f64], a1: &[f64], a2: &[f64], a3: &[f64], x: [f64; 4]) {
    let n = w.len();
    let (a0, a1, a2, a3) = (&a0[..n], &a1[..n], &a2[..n], &a3[..n]);
    for i in 0..n {
        w[i] = (w[i] + (a0[i] * x[0] + a1[i] * x[1])) + (a2[i] * x[2] + a3[i] * x[3]);
    }
}

/// The products of w with four columns, each summed in the order of the rows.
fn dot4(w: &[f64], a0: &[f64], a1: &[f64], a2: &[f64], a3: &[f64]) -> [f64; 4] {
    let (mut s, mut t): (V2, V2) = ([0.0; 2], [0.0; 2]);
    let n = w.len();
    let (a0, a1, a2, a3) = (&a0[..n], &a1[..n], &a2[..n], &a3[..n]);
    let mut i = 0;
    while i + 2 <= n {
        let (w0, w1) = ([w[i]; 2], [w[i + 1]; 2]);
        s = madd(s, [a0[i], a1[i]], w0);
        t = madd(t, [a2[i], a3[i]], w0);
        s = madd(s, [a0[i + 1], a1[i + 1]], w1);
        t = madd(t, [a2[i + 1], a3[i + 1]], w1);
        i += 2;
    }
    if i < n {
        s = madd(s, [a0[i], a1[i]], [w[i]; 2]);
        t = madd(t, [a2[i], a3[i]], [w[i]; 2]);
    }
    [s[0], s[1], t[0], t[1]]
}

/// `dot4` for two columns.
fn dot2(w: &[f64], a0: &[f64], a1: &[f64]) -> [f64; 2] {
    let mut s = [0.0; 2];
    let n = w.len();
    let (a0, a1) = (&a0[..n], &a1[..n]);
    for i in 0..n {
        s = madd(s, [a0[i], a1[i]], [w[i]; 2]);
    }
    s
}

/// C −= A Bᵀ on and below the diagonal, for A the rows of `l` (columns of
/// `height` numbers) from `start` on, B the first of them and C by columns of
/// as many rows as A.
fn subtract_product(l: &[f64], height: usize, start: usize, c: &mut [f64]) {
    let m = height - start;
    let mut pairs = c.chunks_exact_mut(2 * m);
    let mut j = 0;
    for pair in &mut pairs {
        let (c0, c1) = pair.split_at_mut(m);
        // the diagonal entry of the first column, then both columns together
        subtract_column(l, height, start + j, &mut c0[j..j + 1]);
        subtract_columns2(l, height, start + j, &mut c0[j + 1..], &mut c1[j + 1..]);
        j += 2;
    }
    let last = pairs.into_remainder();
    if !last.is_empty() {
        subtract_column(l, height, start + j, &mut last[j..]);
    }
}

/// col −= A bᵀ, b the row `row` of `l` and A its rows from there on.
fn subtract_column(l: &[f64], height: usize, row: usize, col: &mut [f64]) {
    let end = row + col.len();
    // four columns of A at a time
    let mut fours = l.chunks_exact(4 * height);
    for four in &mut fours {
        let a0 = &four[row..end];
        let a1 = &four[height + row..height + end];
        let a2 = &four[2 * height + row..2 * height + end];
        let a3 = &four[3 * height + row..3 * height + end];
        let (b0, b1, b2, b3) = (a0[0], a1[0], a2[0], a3[0]);
        for ((((c, a0), a1), a2), a3) in col.iter_mut().zip(a0).zip(a1).zip(a2).zip(a3) {
            *c -= a0 * b0 + a1 * b1 + a2 * b2 + a3 * b3;
        }
    }
    for a in fours.remainder().chunks_exact(height) {
        let a = &a[row..end];
        let b = a[0];
        for (c, a) in col.iter_mut().zip(a) {
            *c -= a * b;
        }
    }
}

/// `subtract_column` for the columns of rows `row` and `row` + 1 at once,
/// each with the rows from `row` + 1 on.
fn subtract_columns2(l: &[f64], height: usize, row: usize, c0: &mut [f64], c1: &mut [f64]) {
    let n = c0.len();
    let c1 = &mut c1[..n];
    let mut fours = l.chunks_exact(4 * height);
    for four in &mut fours {
        let col = |k: usize| (four[k * height + row], &four[k * height + row + 1..][..n]);
        let ((b0, a0), (b1, a1), (b2, a2), (b3, a3)) = (col(0), col(1), col(2), col(3));
        let (d0, d1, d2, d3) = (a0[0], a1[0], a2[0], a3[0]);
        for i in 0..n {
            let (p, q, r, s) = (a0[i], a1[i], a2[i], a3[i]);
            c0[i] -= p * b0 + q * b1 + r * b2 + s * b3;
            c1[i] -= p * d0 + q * d1 + r * d2 + s * d3;
        }
    }
    for a in fours.remainder().chunks_exact(height) {
        let (b, a) = (a[row], &a[row + 1..][..n]);
        let d = a[0];
        for i in 0..n {
            c0[i] -= a[i] * b;
            c1[i] -= a[i] * d;
        }
    }
}

/// Cholesky factorisation of a panel with columns of `height` numbers, the
/// square on top with the rows below it; the first column whose pivot is not
/// positive, if any.
fn factor_panel(panel: &mut [f64], height: usize) -> std::result::Result<(), usize> {
    for j in 0..panel.len() / height {
        let (before, rest) = panel.split_at_mut(j * height);
        let col = &mut rest[j..height];
        if j > 0 {
            subtract_column(before, height, j, col);
        }
        let d = col[0];
        // (!(d > 0): NaN fails too)
        if d.is_nan() || d <= 0.0 {
            return Err(j);
        }
        let root = d.sqrt();
        col[0] = root;
        for v in &mut col[1..] {
            *v /= root;
        }
    }
    Ok(())
}

/// A sparse symmetric (or structurally symmetric) matrix and its factors.
#[derive(Debug, Clone)]
pub struct SparseCholesky {
    pub n: usize,
    /// Values of the lower triangle of A, in the order of the row pattern.
    pub values: Vec<f64>,
    /// Index of the diagonal of each row in `values`.
    pub diag: Vec<usize>,
    sym: Arc<Symbolic>,
    /// Values of L: the supernodes' panels, or in the order of `li` for an unsymmetric matrix.
    lx: Vec<f64>,
    /// Unsymmetric matrices: A(j, i) above the diagonal at the position of
    /// A(i, j) (i > j) in `values`; None for a symmetric matrix.
    pub upper: Option<Vec<f64>>,
    /// U of A = L U by rows, in the layout of lx (U(j, j) first, then U(j, li[p])).
    ux: Option<Vec<f64>>,
    pub factored: bool,
}

impl SparseCholesky {
    fn with_symbolic(sym: Arc<Symbolic>, unsymmetric: bool) -> Self {
        let n = sym.n;
        let nv = sym.row_cols.len();
        let nl = if unsymmetric {
            sym.li.len()
        } else {
            sym.supernodes.last().map_or(0, |s| sym.panel(s).end)
        };
        let diag = (0..n).map(|i| sym.row_ptr[i + 1] - 1).collect();
        SparseCholesky {
            n,
            values: vec![0.0; nv],
            diag,
            lx: vec![0.0; nl],
            upper: if unsymmetric {
                Some(vec![0.0; nv])
            } else {
                None
            },
            ux: if unsymmetric {
                Some(vec![0.0; nl])
            } else {
                None
            },
            factored: false,
            sym,
        }
    }

    /// Matrix of n equations whose nonzeros are the couplings within each
    /// group of `size` equations in `groups` (an element's degrees of
    /// freedom; −1 entries are skipped). Equations should already be in a
    /// fill-reducing order.
    pub fn from_groups(n: usize, groups: &[i64], size: usize) -> SparseCholesky {
        // Row patterns of the lower triangle.
        let mut rows: Vec<Vec<usize>> = vec![Vec::new(); n];
        let mut g = 0;
        while g < groups.len() {
            for a in 0..size {
                let i = groups[g + a];
                if i < 0 {
                    continue;
                }
                for b in 0..size {
                    let j = groups[g + b];
                    if j >= 0 && j <= i {
                        rows[i as usize].push(j as usize);
                    }
                }
            }
            g += size;
        }
        let mut row_ptr = vec![0usize; n + 1];
        for i in 0..n {
            rows[i].push(i);
            // (Int32Array.prototype.sort: numeric)
            rows[i].sort();
            rows[i].dedup();
            row_ptr[i + 1] = row_ptr[i] + rows[i].len();
        }
        let nnz = row_ptr[n];
        let mut row_cols = Vec::with_capacity(nnz);
        for r in &rows {
            row_cols.extend_from_slice(r);
        }
        drop(rows);

        // Elimination tree (Davis 2006, ch. 4).
        let mut parent = vec![-1i64; n];
        let mut ancestor = vec![-1i64; n];
        for k in 0..n {
            for &col in &row_cols[row_ptr[k]..row_ptr[k + 1] - 1] {
                let mut i = col as i64;
                while i != -1 && (i as usize) < k {
                    let next = ancestor[i as usize];
                    ancestor[i as usize] = k as i64;
                    if next == -1 {
                        parent[i as usize] = k as i64;
                    }
                    i = next;
                }
            }
        }
        // Column counts and row patterns of L from the row subtrees.
        let mut count = vec![1usize; n];
        let mut mark = vec![-1i64; n];
        let mut stack = vec![0usize; n];
        let reach =
            |k: usize, mark: &mut [i64], stack: &mut [usize], visit: &mut dyn FnMut(usize)| {
                mark[k] = k as i64;
                for &col in &row_cols[row_ptr[k]..row_ptr[k + 1] - 1] {
                    let mut len = 0;
                    let mut i = col;
                    while mark[i] != k as i64 {
                        stack[len] = i;
                        len += 1;
                        mark[i] = k as i64;
                        i = parent[i] as usize;
                    }
                    while len > 0 {
                        len -= 1;
                        visit(stack[len]);
                    }
                }
            };
        for k in 0..n {
            reach(k, &mut mark, &mut stack, &mut |i| count[i] += 1);
        }
        let mut lp = vec![0usize; n + 1];
        for j in 0..n {
            lp[j + 1] = lp[j] + count[j];
        }
        // Diagonal first, then row k of every column in the pattern of row k:
        // taking k in increasing order sorts each column.
        let mut li = vec![0usize; lp[n]];
        let mut next = vec![0usize; n];
        for j in 0..n {
            li[lp[j]] = j;
            next[j] = lp[j] + 1;
        }
        mark.fill(-1);
        for k in 0..n {
            reach(k, &mut mark, &mut stack, &mut |i| {
                li[next[i]] = k;
                next[i] += 1;
            });
        }
        let mut sym = Symbolic {
            n,
            row_ptr,
            row_cols,
            lp,
            li,
            parent,
            supernodes: Vec::new(),
            a_pos: Vec::with_capacity(nnz),
            below: Vec::new(),
            max_below: 0,
            max_columns: 0,
        };
        sym.find_supernodes();
        SparseCholesky::with_symbolic(Arc::new(sym), false)
    }

    /// A zero matrix with the same pattern (and symbolic factorisation), with its own upper triangle if `unsymmetric`.
    pub fn empty_copy(&self, unsymmetric: bool) -> SparseCholesky {
        SparseCholesky::with_symbolic(Arc::clone(&self.sym), unsymmetric)
    }

    /// Add v to entries (i, j) and (j, i) (once on the diagonal): a symmetric contribution.
    pub fn add(&mut self, i: usize, j: usize, v: f64) -> Result<()> {
        let p = self.index_of(i, j)?;
        self.values[p] += v;
        if let Some(upper) = self.upper.as_mut() {
            if i != j {
                upper[p] += v;
            }
        }
        Ok(())
    }

    /// Position of entry (i, j) (or (j, i)) in `values`; an error outside the pattern.
    pub fn index_of(&self, i: usize, j: usize) -> Result<usize> {
        let (i, j) = if j > i { (j, i) } else { (i, j) };
        let row_ptr = &self.sym.row_ptr;
        let row_cols = &self.sym.row_cols;
        if i >= self.n {
            return Err(EngineError::new(format!(
                "entry ({i}, {j}) is outside the matrix pattern"
            )));
        }
        let mut lo = row_ptr[i];
        let mut hi = row_ptr[i + 1] - 1;
        while lo < hi {
            let mid = (lo + hi) >> 1;
            if row_cols[mid] < j {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        if row_cols[lo] != j {
            return Err(EngineError::new(format!(
                "entry ({i}, {j}) is outside the matrix pattern"
            )));
        }
        Ok(lo)
    }

    /// Cholesky factorisation A = L Lᵀ (L U for an unsymmetric matrix). An
    /// error if A is not positive definite (has a zero pivot).
    pub fn factor(&mut self) -> Result<()> {
        // (false until it completes: a failed factorisation leaves none to reuse)
        self.factored = false;
        if self.upper.is_some() {
            return self.factor_lu();
        }
        self.sym.factor(&self.values, &mut self.lx).map_err(|k| {
            EngineError::new(format!(
                "stiffness matrix not positive definite at equation {k}"
            ))
        })?;
        self.factored = true;
        Ok(())
    }

    /// A = L U without pivoting, L unit lower triangular. For row k, with the
    /// pattern of row k of L (the reach of A(k, 0…k−1) in the elimination
    /// tree, which is also the pattern of column k of U), in topological order:
    /// L(k, i) = x_i / U(i, i), x_r −= L(k, i)·U(i, r); U(i, k) = y_i,
    /// y_r −= L(r, i)·U(i, k); then U(k, k) = A(k, k) − Σ L(k, i)·U(i, k).
    fn factor_lu(&mut self) -> Result<()> {
        let sym = &*self.sym;
        let n = sym.n;
        let (row_ptr, row_cols, lp, li, parent) =
            (&sym.row_ptr, &sym.row_cols, &sym.lp, &sym.li, &sym.parent);
        let a = &self.values;
        let au = self.upper.as_ref().expect("unsymmetric matrix");
        let lx = &mut self.lx;
        let ux = self.ux.as_mut().expect("unsymmetric matrix");
        let mut x = vec![0.0f64; n];
        let mut y = vec![0.0f64; n];
        let mut next = vec![0usize; n];
        for j in 0..n {
            next[j] = lp[j] + 1;
            lx[lp[j]] = 1.0;
        }
        let mut mark = vec![-1i64; n];
        let mut stack = vec![0usize; n];
        let mut pattern = vec![0usize; n];
        for k in 0..n {
            let mut top = n;
            mark[k] = k as i64;
            for p in row_ptr[k]..row_ptr[k + 1] - 1 {
                let mut i = row_cols[p];
                let mut len = 0;
                x[i] = a[p];
                y[i] = au[p];
                while mark[i] != k as i64 {
                    stack[len] = i;
                    len += 1;
                    mark[i] = k as i64;
                    i = parent[i] as usize;
                }
                while len > 0 {
                    top -= 1;
                    len -= 1;
                    pattern[top] = stack[len];
                }
            }
            let akk = a[row_ptr[k + 1] - 1];
            let mut d = akk;
            while top < n {
                let i = pattern[top];
                let lki = x[i] / ux[lp[i]];
                let uik = y[i];
                x[i] = 0.0;
                y[i] = 0.0;
                let end = next[i];
                for p in lp[i] + 1..end {
                    let r = li[p];
                    x[r] -= ux[p] * lki;
                    y[r] -= lx[p] * uik;
                }
                d -= lki * uik;
                lx[end] = lki;
                ux[end] = uik;
                next[i] += 1;
                top += 1;
            }
            // (!(|d| > 1e-12 |akk|): NaN fails too)
            let ok = d.abs() > 1e-12 * akk.abs();
            if !ok {
                return Err(EngineError::new(format!("zero pivot at equation {k}")));
            }
            ux[lp[k]] = d;
        }
        self.factored = true;
        Ok(())
    }

    /// Solve A x = b in place (after `factor`).
    pub fn solve(&self, b: &mut [f64]) {
        let sym = &*self.sym;
        let lx = &self.lx;
        if let Some(ux) = self.ux.as_ref() {
            let n = sym.n;
            let (lp, li) = (&sym.lp, &sym.li);
            for j in 0..n {
                let bj = b[j];
                if bj != 0.0 {
                    for p in lp[j] + 1..lp[j + 1] {
                        b[li[p]] -= lx[p] * bj;
                    }
                }
            }
            for j in (0..n).rev() {
                let mut s = b[j];
                for p in lp[j] + 1..lp[j + 1] {
                    s -= ux[p] * b[li[p]];
                }
                b[j] = s / ux[lp[j]];
            }
        } else {
            sym.solve(lx, b);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fem::model::{build_fe_model, FeModelOptions};
    use crate::model::build_slope::build_slope;
    use crate::model::canonical::to_canonical_slope_definition;
    use crate::types::SlopeDefinition;
    use serde_json::json;

    // The factorisation and the solve written out one entry at a time, with
    // the additions in the order the blocked loops must keep: the result is
    // the same bit for bit.

    /// C −= A Bᵀ (`subtract_product`): per entry, the products of four
    /// columns of A are summed and subtracted, then those of the columns left
    /// over one by one.
    fn plain_subtract_product(l: &[f64], height: usize, start: usize, c: &mut [f64]) {
        let (columns, m) = (l.len() / height, height - start);
        for j in 0..c.len() / m {
            for i in j..m {
                let ab = |q: usize| l[q * height + start + i] * l[q * height + start + j];
                let v = &mut c[j * m + i];
                let mut q = 0;
                while q + 4 <= columns {
                    *v -= ab(q) + ab(q + 1) + ab(q + 2) + ab(q + 3);
                    q += 4;
                }
                for q in q..columns {
                    *v -= ab(q);
                }
            }
        }
    }

    fn plain_factor_panel(panel: &mut [f64], height: usize) {
        for j in 0..panel.len() / height {
            let (before, rest) = panel.split_at_mut(j * height);
            let col = &mut rest[j..height];
            plain_subtract_product(before, height, j, col);
            let root = col[0].sqrt();
            col[0] = root;
            for v in &mut col[1..] {
                *v /= root;
            }
        }
    }

    fn plain_factor(sym: &Symbolic, a: &[f64]) -> Vec<f64> {
        let mut lx = vec![0.0; sym.supernodes.last().map_or(0, |s| sym.panel(s).end)];
        for (&p, &v) in sym.a_pos.iter().zip(a) {
            lx[p] = v;
        }
        for s in &sym.supernodes {
            let rows = sym.rows(s);
            for u in &s.updates {
                let from = &sym.supernodes[u.from];
                let from_rows = sym.rows(from);
                let m = from_rows.len() - u.start;
                let mut product = vec![0.0; m * (u.end - u.start)];
                let l = &lx[sym.panel(from)];
                plain_subtract_product(l, from_rows.len(), u.start, &mut product);
                for j in 0..u.end - u.start {
                    for i in j..m {
                        let row = rows.binary_search(&from_rows[u.start + i]).unwrap();
                        let column = from_rows[u.start + j] - s.first;
                        lx[s.panel + column * rows.len() + row] += product[j * m + i];
                    }
                }
            }
            plain_factor_panel(&mut lx[sym.panel(s)], rows.len());
        }
        lx
    }

    /// L Lᵀ x = b: the columns of a supernode in pairs from its first, a last
    /// odd one alone; the rows below it are summed apart.
    fn plain_solve(sym: &Symbolic, lx: &[f64], b: &[f64]) -> Vec<f64> {
        let mut x = b.to_vec();
        for s in &sym.supernodes {
            let (rows, n) = (sym.rows(s), s.columns);
            let l = |i: usize, j: usize| lx[s.panel + j * rows.len() + i];
            let mut w = vec![0.0; rows.len()];
            for j in (0..n).step_by(2) {
                if j + 1 == n {
                    x[s.first + j] /= l(j, j);
                    for i in n..rows.len() {
                        w[i] += l(i, j) * x[s.first + j];
                    }
                    continue;
                }
                let x0 = x[s.first + j] / l(j, j);
                let x1 = (x[s.first + j + 1] - l(j + 1, j) * x0) / l(j + 1, j + 1);
                x[s.first + j] = x0;
                x[s.first + j + 1] = x1;
                for i in j + 2..n {
                    x[s.first + i] -= l(i, j) * x0 + l(i, j + 1) * x1;
                }
                for i in n..rows.len() {
                    w[i] += l(i, j) * x0 + l(i, j + 1) * x1;
                }
            }
            for i in n..rows.len() {
                x[rows[i]] -= w[i];
            }
        }
        for s in sym.supernodes.iter().rev() {
            let (rows, n) = (sym.rows(s), s.columns);
            let l = |i: usize, j: usize| lx[s.panel + j * rows.len() + i];
            // Σ L(i, j) x_i over the rows below, then those of later columns
            let sum = |x: &[f64], j: usize, from: usize| {
                let mut sum = 0.0;
                for i in (n..rows.len()).chain(from..n) {
                    sum += l(i, j) * x[rows[i]];
                }
                sum
            };
            for j in (0..n).step_by(2).rev() {
                let at = s.first + j;
                if j + 1 == n {
                    x[at] = (x[at] - sum(&x, j, n)) / l(j, j);
                    continue;
                }
                let (sum0, sum1) = (sum(&x, j, j + 2), sum(&x, j + 1, j + 2));
                x[at + 1] = (x[at + 1] - sum1) / l(j + 1, j + 1);
                x[at] = (x[at] - sum0 - l(j + 1, j) * x[at + 1]) / l(j, j);
            }
        }
        x
    }

    /// Numbers in [0, 1) (linear congruential).
    fn random(seed: &mut u64) -> f64 {
        *seed = seed
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        (*seed >> 11) as f64 / (1u64 << 53) as f64
    }

    fn bits(v: &[f64]) -> Vec<u64> {
        v.iter().map(|v| v.to_bits()).collect()
    }

    /// Factorises `k` and solves, against the plain loops.
    fn check(name: &str, k: &mut SparseCholesky, seed: &mut u64) {
        k.factor().unwrap();
        // (the entries above the diagonal of a panel are not used: 0 in both)
        let lx = plain_factor(&k.sym, &k.values);
        assert!(bits(&k.lx) == bits(&lx), "{name}: the factor");
        for _ in 0..3 {
            let b: Vec<f64> = (0..k.n).map(|_| 2.0 * random(seed) - 1.0).collect();
            let mut x = b.clone();
            k.solve(&mut x);
            let plain = plain_solve(&k.sym, &lx, &b);
            assert!(bits(&x) == bits(&plain), "{name}: the solution");
        }
    }

    /// The supernodes of `k` by columns (to 9) and rows below (to 9, more as 9).
    fn count_shapes(k: &SparseCholesky, seen: &mut [[usize; 10]; 10]) {
        for s in &k.sym.supernodes {
            if s.columns < 10 {
                seen[s.columns][s.below.len().min(9)] += 1;
            }
        }
    }

    #[test]
    fn the_blocked_loops_give_the_bits_of_the_plain_ones_on_random_matrices() {
        let mut seed = 7;
        let mut seen = [[0; 10]; 10];
        let mut sizes = [0; 4];
        for n in (1..=40).chain([63, 90, 121, 200]) {
            for _ in 0..12 {
                // blocks of 1 to 9 equations, each coupled to some later ones
                let mut groups: Vec<i64> = Vec::new();
                const SIZE: usize = 20;
                let mut i = 0;
                while i < n {
                    let end = n.min(i + 1 + (9.0 * random(&mut seed)) as usize);
                    let mut group: Vec<i64> = (i..end).map(|q| q as i64).collect();
                    for _ in 0..(11.0 * random(&mut seed)) as usize {
                        let q = end + ((n - end) as f64 * random(&mut seed)) as usize;
                        if q < n && !group.contains(&(q as i64)) {
                            group.push(q as i64);
                        }
                    }
                    group.resize(SIZE, -1);
                    groups.extend(group);
                    i = end;
                }
                let mut k = SparseCholesky::from_groups(n, &groups, SIZE);
                // diagonally dominant: positive definite
                let mut sum = vec![1.0; n];
                for i in 0..n {
                    for p in k.sym.row_ptr[i]..k.sym.row_ptr[i + 1] - 1 {
                        let v = 2.0 * random(&mut seed) - 1.0;
                        k.values[p] = v;
                        sum[i] += v.abs();
                        sum[k.sym.row_cols[p]] += v.abs();
                    }
                }
                for i in 0..n {
                    k.values[k.diag[i]] = sum[i];
                }
                check(&format!("{n} equations"), &mut k, &mut seed);
                count_shapes(&k, &mut seen);
                sizes[n % 4] += 1;
            }
        }
        assert!(sizes.iter().all(|&n| n > 0));
        // every remainder of the blocks, in columns and in rows
        for columns in 1..=9 {
            for below in 0..=9 {
                assert!(seen[columns][below] > 0, "no {columns} × {below}");
            }
        }
    }

    #[test]
    fn the_blocked_loops_give_the_bits_of_the_plain_ones_on_a_stiffness_matrix() {
        let def: SlopeDefinition = serde_json::from_value(json!({
            "coordinates": [[0, 0], [0, 10], [10, 10], [20, 5], [40, 5], [40, 0]],
            "materials": [{ "name": "Soil", "model": { "kind": "mohr-coulomb", "unitWeight": 20, "cohesion": 8, "frictionAngle": 25 } }],
        }))
        .unwrap();
        let slope = build_slope(&to_canonical_slope_definition(&def, None).unwrap()).unwrap();
        let options = FeModelOptions {
            element_size: Some(1.0),
            ..Default::default()
        };
        let mut k = build_fe_model(&slope, &options).unwrap().k;
        assert!(k.n > 1000, "{} equations", k.n);
        check("the stiffness matrix", &mut k, &mut 3);
    }
}
