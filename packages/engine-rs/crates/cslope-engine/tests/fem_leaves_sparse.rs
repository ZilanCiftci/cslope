//! fem/sparse.rs: the TypeScript unit tests (fem/model.test.ts,
//! "SparseCholesky"), ported. (The differential tests against the TypeScript engine's fixtures were removed with it at the cutover, PORTING.md.)
#![allow(clippy::needless_range_loop)]

mod common;

use cslope_engine::js::math as jsm;

use cslope_engine::fem::sparse::{nested_dissection, SparseCholesky};

/// `add` on an unsymmetric matrix adds to both triangles, and positions match the pattern.
#[test]
fn add_and_index_of() {
    let groups: Vec<i64> = vec![0, 1, 2, -1, 2, 3];
    let k = SparseCholesky::from_groups(4, &groups, 3);
    let mut u = k.empty_copy(true);
    u.add(2, 1, 0.5).unwrap();
    u.add(1, 1, 2.0).unwrap();
    let p = u.index_of(1, 2).unwrap();
    assert_eq!(p, u.index_of(2, 1).unwrap());
    assert_eq!(u.values[p], 0.5);
    assert_eq!(u.upper.as_ref().unwrap()[p], 0.5);
    let d = u.index_of(1, 1).unwrap();
    assert_eq!(d, u.diag[1]);
    assert_eq!(u.upper.as_ref().unwrap()[d], 0.0);
    assert_eq!(
        u.index_of(3, 0).unwrap_err().message,
        "entry (3, 0) is outside the matrix pattern"
    );
    assert_eq!(
        u.add(0, 3, 1.0).unwrap_err().message,
        "entry (3, 0) is outside the matrix pattern"
    );
}

// fem/model.test.ts: "solves a positive definite system on a grid in nested dissection order"
#[test]
fn solves_a_positive_definite_system_on_a_grid_in_nested_dissection_order() {
    // 2 unknowns per node of a 9 × 7 grid, coupled within each cell's 4 nodes.
    let (nx, ny) = (9usize, 7usize);
    let nn = nx * ny;
    let x: Vec<f64> = (0..nn).map(|i| (i % nx) as f64).collect();
    let y: Vec<f64> = (0..nn).map(|i| (i / nx) as f64).collect();
    let mut cells: Vec<usize> = Vec::new();
    for j in 0..ny - 1 {
        for i in 0..nx - 1 {
            cells.extend_from_slice(&[
                j * nx + i,
                j * nx + i + 1,
                (j + 1) * nx + i + 1,
                (j + 1) * nx + i,
            ]);
        }
    }
    let mut adj: Vec<Vec<usize>> = vec![Vec::new(); nn];
    for c in (0..cells.len()).step_by(4) {
        for a in 0..4 {
            for b in 0..4 {
                if a != b && !adj[cells[c + a]].contains(&cells[c + b]) {
                    adj[cells[c + a]].push(cells[c + b]);
                }
            }
        }
    }
    let perm = nested_dissection(&x, &y, &adj);
    let mut sorted = perm.clone();
    sorted.sort();
    assert_eq!(sorted, (0..nn).collect::<Vec<_>>());
    let mut pos = vec![0usize; nn];
    for (k, &v) in perm.iter().enumerate() {
        pos[v] = k;
    }
    let n = 2 * nn;
    let mut groups = vec![0i64; 2 * cells.len()];
    for (k, &v) in cells.iter().enumerate() {
        groups[2 * k] = 2 * pos[v] as i64;
        groups[2 * k + 1] = 2 * pos[v] as i64 + 1;
    }
    let mut k = SparseCholesky::from_groups(n, &groups, 8);
    // dense reference: diagonally dominant within the pattern
    let mut dense = vec![vec![0.0f64; n]; n];
    for c in (0..groups.len()).step_by(8) {
        for a in 0..8 {
            for b in 0..8 {
                let (i, j) = (groups[c + a] as usize, groups[c + b] as usize);
                dense[i][j] += if i == j {
                    10.0
                } else {
                    -0.1 - ((i + 2 * j + i * j) % 3) as f64 * 0.05
                };
            }
        }
    }
    for i in 0..n {
        for j in 0..i {
            let v = (dense[i][j] + dense[j][i]) / 2.0;
            dense[i][j] = v;
            dense[j][i] = v;
        }
    }
    for i in 0..n {
        for j in 0..=i {
            if dense[i][j] != 0.0 {
                k.add(i, j, dense[i][j]).unwrap();
            }
        }
    }
    k.factor().unwrap();
    let x_true: Vec<f64> = (0..n).map(|i| jsm::sin(i as f64)).collect();
    let mut b = vec![0.0; n];
    for i in 0..n {
        for j in 0..n {
            b[i] += dense[i][j] * x_true[j];
        }
    }
    k.solve(&mut b);
    for i in 0..n {
        assert!(
            (b[i] - x_true[i]).abs() < 5e-11,
            "{i}: {} vs {}",
            b[i],
            x_true[i]
        );
    }
    // a copy shares the pattern and starts from zero
    let mut k2 = k.empty_copy(false);
    assert!(k2.values.iter().all(|&v| v == 0.0));
    let err = k2.factor().unwrap_err();
    assert!(err.message.contains("not positive definite"), "{err}");
    assert!(!k2.factored);
}

// fem/model.test.ts: "solves an unsymmetric system with the same pattern by LU"
#[test]
fn solves_an_unsymmetric_system_with_the_same_pattern_by_lu() {
    let (nx, ny) = (7usize, 5usize);
    let nn = nx * ny;
    let mut groups: Vec<i64> = Vec::new();
    for j in 0..ny - 1 {
        for i in 0..nx - 1 {
            groups.extend(
                [
                    j * nx + i,
                    j * nx + i + 1,
                    (j + 1) * nx + i + 1,
                    (j + 1) * nx + i,
                ]
                .map(|v| v as i64),
            );
        }
    }
    let mut k = SparseCholesky::from_groups(nn, &groups, 4).empty_copy(true);
    let mut dense = vec![vec![0.0f64; nn]; nn];
    for c in (0..groups.len()).step_by(4) {
        for a in 0..4 {
            for b in 0..4 {
                let (i, j) = (groups[c + a] as usize, groups[c + b] as usize);
                dense[i][j] += if i == j {
                    4.0
                } else {
                    -0.3 + 0.2 * jsm::sin((3 * i + j) as f64)
                };
            }
        }
    }
    // entries below the diagonal in `values`, above it in `upper` at the lower entry's position
    for i in 0..nn {
        for j in 0..nn {
            if dense[i][j] == 0.0 {
                continue;
            }
            let p = k.index_of(i, j).unwrap();
            if j <= i {
                k.values[p] += dense[i][j];
            } else {
                k.upper.as_mut().unwrap()[p] += dense[i][j];
            }
        }
    }
    // `add` is a symmetric contribution: both triangles
    k.add(3, 2, 0.5).unwrap();
    dense[3][2] += 0.5;
    dense[2][3] += 0.5;
    k.factor().unwrap();
    let x_true: Vec<f64> = (0..nn).map(|i| jsm::cos(i as f64)).collect();
    let mut b = vec![0.0; nn];
    for i in 0..nn {
        for j in 0..nn {
            b[i] += dense[i][j] * x_true[j];
        }
    }
    k.solve(&mut b);
    for i in 0..nn {
        assert!(
            (b[i] - x_true[i]).abs() < 5e-11,
            "{i}: {} vs {}",
            b[i],
            x_true[i]
        );
    }
}

#[test]
fn zero_pivot_of_lu() {
    let groups: Vec<i64> = vec![0, 1];
    let mut k = SparseCholesky::from_groups(2, &groups, 2).empty_copy(true);
    k.add(0, 0, 1.0).unwrap();
    k.add(1, 0, 1.0).unwrap();
    k.add(1, 1, 1.0).unwrap();
    assert_eq!(k.factor().unwrap_err().message, "zero pivot at equation 1");
    assert!(!k.factored);
}

// The supernodal factorisation and solve against a plain dense Cholesky.

/// Numbers in [0, 1) (linear congruential).
struct Random(u64);

impl Random {
    fn next(&mut self) -> f64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        (self.0 >> 11) as f64 / (1u64 << 53) as f64
    }

    fn below(&mut self, n: usize) -> usize {
        (self.next() * n as f64) as usize
    }
}

/// A structure: its name, the number of equations, the groups of coupled
/// equations and their size.
type Structure = (String, usize, Vec<i64>, usize);

/// Pairs (i, j) as groups.
fn pairs(list: impl IntoIterator<Item = (usize, usize)>) -> Vec<i64> {
    list.into_iter()
        .flat_map(|(i, j)| [i as i64, j as i64])
        .collect()
}

/// A grid of nx × ny nodes with `dofs` equations each, coupled within its
/// cells, in nested dissection order; some equations fixed (−1).
fn grid(nx: usize, ny: usize, dofs: usize, fixed: bool) -> (usize, Vec<i64>) {
    let nn = nx * ny;
    let x: Vec<f64> = (0..nn).map(|i| (i % nx) as f64).collect();
    let y: Vec<f64> = (0..nn).map(|i| (i / nx) as f64).collect();
    let mut cells = Vec::new();
    let mut adj: Vec<Vec<usize>> = vec![Vec::new(); nn];
    for j in 0..ny - 1 {
        for i in 0..nx - 1 {
            let v = j * nx + i;
            let cell = [v, v + 1, v + nx, v + nx + 1];
            for a in cell {
                for b in cell {
                    if a != b && !adj[a].contains(&b) {
                        adj[a].push(b);
                    }
                }
            }
            cells.push(cell);
        }
    }
    let mut eq = vec![-1i64; dofs * nn];
    let mut n = 0;
    for v in nested_dissection(&x, &y, &adj) {
        for d in 0..dofs {
            // (the nodes at the bottom are fixed in the last direction)
            if !fixed || v >= nx || d + 1 < dofs {
                eq[dofs * v + d] = n;
                n += 1;
            }
        }
    }
    let groups = cells
        .iter()
        .flat_map(|cell| cell.iter().flat_map(|&v| dofs * v..dofs * v + dofs))
        .map(|k| eq[k])
        .collect();
    (n as usize, groups)
}

fn structures(random: &mut Random) -> Vec<Structure> {
    let mut out: Vec<Structure> = vec![
        // (no equations at all)
        ("empty".into(), 0, Vec::new(), 1),
        ("diagonal".into(), 7, Vec::new(), 1),
    ];
    for n in 1..=14 {
        // (one supernode of n columns)
        out.push((format!("dense {n}"), n, (0..n as i64).collect(), n));
    }
    let n = 12;
    out.push((
        "arrow, tip last".into(),
        n,
        pairs((0..n - 1).map(|i| (i, n - 1))),
        2,
    ));
    out.push((
        "arrow, tip first".into(),
        n,
        pairs((1..n).map(|i| (0, i))),
        2,
    ));
    out.push((
        "tridiagonal".into(),
        n,
        pairs((1..n).map(|i| (i - 1, i))),
        2,
    ));
    // two dense parts and an equation alone, and two parts that alternate
    out.push((
        "separate parts".into(),
        11,
        vec![0, 1, 2, 3, 4, 6, 7, 8, 9, 10],
        5,
    ));
    out.push((
        "alternating parts".into(),
        n,
        pairs((2..n).map(|i| (i - 2, i))),
        2,
    ));
    for (nx, ny, dofs, fixed) in [(5, 4, 1, false), (9, 6, 2, true), (12, 9, 2, false)] {
        let (n, groups) = grid(nx, ny, dofs, fixed);
        out.push((format!("grid {nx} × {ny} × {dofs}"), n, groups, 4 * dofs));
    }
    for k in 0..60 {
        let n = 2 + random.below(40);
        let size = 2 + random.below(4);
        let count = random.below(2 * n);
        let groups = (0..count * size)
            .map(|_| random.below(n + 1) as i64 - 1)
            .collect();
        out.push((format!("random {k}"), n, groups, size));
    }
    out
}

/// A random positive definite matrix of a structure, dense: a sum of v vᵀ
/// over the groups (some entries of v zero) and a small diagonal.
fn positive_definite(s: &Structure, random: &mut Random) -> Vec<Vec<f64>> {
    let (_, n, groups, size) = s;
    let mut a = vec![vec![0.0; *n]; *n];
    for i in 0..*n {
        a[i][i] = 0.1 + random.next();
    }
    for group in groups.chunks_exact(*size) {
        for _ in 0..2 {
            let mut v = vec![0.0; *n];
            for &q in group.iter().filter(|&&q| q >= 0) {
                v[q as usize] = if random.next() < 0.1 {
                    0.0
                } else {
                    2.0 * random.next() - 1.0
                };
            }
            for i in 0..*n {
                for j in 0..*n {
                    a[i][j] += v[i] * v[j];
                }
            }
        }
    }
    a
}

/// Sets the values of `k` from the lower triangle of a dense matrix.
fn set(k: &mut SparseCholesky, a: &[Vec<f64>]) {
    k.values.fill(0.0);
    for i in 0..a.len() {
        for j in 0..=i {
            if a[i][j] != 0.0 {
                k.add(i, j, a[i][j]).unwrap();
            }
        }
    }
}

/// Dense Cholesky factor, or the equation whose pivot is not positive.
fn dense_factor(a: &[Vec<f64>]) -> Result<Vec<Vec<f64>>, usize> {
    let n = a.len();
    let mut l = vec![vec![0.0; n]; n];
    for i in 0..n {
        for j in 0..=i {
            let mut v = a[i][j];
            for q in 0..j {
                v -= l[i][q] * l[j][q];
            }
            if i > j {
                l[i][j] = v / l[j][j];
            } else if v > 0.0 {
                l[i][i] = v.sqrt();
            } else {
                return Err(i);
            }
        }
    }
    Ok(l)
}

fn dense_solve(l: &[Vec<f64>], b: &[f64]) -> Vec<f64> {
    let n = b.len();
    let mut x = b.to_vec();
    for i in 0..n {
        for q in 0..i {
            x[i] -= l[i][q] * x[q];
        }
        x[i] /= l[i][i];
    }
    for i in (0..n).rev() {
        for q in i + 1..n {
            x[i] -= l[q][i] * x[q];
        }
        x[i] /= l[i][i];
    }
    x
}

fn solution(k: &SparseCholesky, b: &[f64]) -> Vec<f64> {
    let mut x = b.to_vec();
    k.solve(&mut x);
    x
}

#[track_caller]
fn assert_solves(name: &str, k: &SparseCholesky, a: &[Vec<f64>], b: &[f64]) {
    let expected = dense_solve(&dense_factor(a).unwrap(), b);
    let scale = expected.iter().fold(0.0, |m, v| jsm::max(m, v.abs()));
    for (i, (x, e)) in solution(k, b).iter().zip(&expected).enumerate() {
        assert!((x - e).abs() <= 1e-11 * scale, "{name}, {i}: {x} vs {e}");
    }
}

#[test]
fn factorises_and_solves_every_structure_as_a_dense_cholesky() {
    let mut random = Random(1);
    for s in structures(&mut random) {
        let (name, n, groups, size) = &s;
        let mut k = SparseCholesky::from_groups(*n, groups, *size);
        // the same matrix object takes new values, a copy of it others
        for _ in 0..3 {
            let a = positive_definite(&s, &mut random);
            let b: Vec<f64> = (0..*n).map(|_| 2.0 * random.next() - 1.0).collect();
            set(&mut k, &a);
            k.factor().unwrap();
            assert!(k.factored);
            assert_solves(name, &k, &a, &b);
            let mut copy = k.empty_copy(false);
            set(&mut copy, &a);
            copy.factor().unwrap();
            assert_eq!(solution(&copy, &b), solution(&k, &b), "{name}: a copy");
            // again with what the factorisation before left
            k.factor().unwrap();
            assert_eq!(solution(&copy, &b), solution(&k, &b), "{name}: again");
        }
    }
}

#[test]
fn names_the_first_equation_whose_pivot_is_not_positive() {
    let mut random = Random(2);
    for s in structures(&mut random) {
        let (name, n, groups, size) = &s;
        let mut k = SparseCholesky::from_groups(*n, groups, *size);
        let good = positive_definite(&s, &mut random);
        let l = dense_factor(&good).unwrap();
        let b: Vec<f64> = (0..*n).map(|i| 1.0 + i as f64).collect();
        for at in 0..*n {
            // a pivot below zero, and entries that are not numbers
            let mut negative = good.clone();
            negative[at][at] -= 1.5 * l[at][at] * l[at][at];
            let mut nan = good.clone();
            nan[at][at] = f64::NAN;
            for a in [&negative, &nan] {
                let first = dense_factor(a).unwrap_err();
                assert_eq!(first, at);
                set(&mut k, a);
                assert_eq!(
                    k.factor().unwrap_err().message,
                    format!("stiffness matrix not positive definite at equation {at}"),
                    "{name}"
                );
                assert!(!k.factored);
            }
        }
        // the failures leave nothing behind
        set(&mut k, &good);
        k.factor().unwrap();
        assert_solves(name, &k, &good, &b);
    }
}

#[test]
fn a_pivot_of_zero_and_an_infinite_entry_are_not_positive_definite() {
    // 1 everywhere: the second pivot is exactly 0
    let mut k = SparseCholesky::from_groups(3, &[0, 1, 2], 3);
    for (i, j) in [(0, 0), (1, 0), (1, 1), (2, 0), (2, 1), (2, 2)] {
        k.add(i, j, 1.0).unwrap();
    }
    let message = |k: &mut SparseCholesky| k.factor().unwrap_err().message;
    assert!(message(&mut k).ends_with("at equation 1"));
    // an entry of row 2 reaches the pivot of its own row, not one before
    let p = k.index_of(1, 1).unwrap();
    k.values[p] = 2.0;
    for v in [f64::INFINITY, f64::NAN] {
        let p = k.index_of(2, 0).unwrap();
        k.values[p] = v;
        assert!(message(&mut k).ends_with("at equation 2"));
    }
}
