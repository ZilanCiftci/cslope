//! Array helpers with JavaScript semantics.

use std::cmp::Ordering;

/// The order a JavaScript comparator `a - b` gives (-0 equal to +0, an
/// infinity equal to itself), with every NaN equal to another and after all
/// numbers. So it is consistent (a total preorder) for every f64, which
/// std's sort needs: it may panic on an inconsistent comparator, and
/// `a - b` is one with a NaN, equal to everything.
fn compare(a: f64, b: f64) -> Ordering {
    a.partial_cmp(&b)
        .unwrap_or_else(|| a.is_nan().cmp(&b.is_nan()))
}

/// Below this length `insertion_sort_by` makes V8's comparisons.
const SHORT: usize = 64;

/// `array.sort((a, b) => key(a) - key(b))`: std's stable sort. For a
/// consistent comparator the stable order is unique, so it is the order
/// JavaScript gives. NaN keys make `a - b` inconsistent (NaN can come from a
/// Python dict or an imported drawing, which are not validated): fewer than
/// 64 items then get JavaScript's order all the same, more have the NaN last.
pub fn sort_by_number<T>(items: &mut [T], key: impl Fn(&T) -> f64) {
    if items.len() < SHORT && items.iter().any(|x| key(x).is_nan()) {
        let keys: Vec<(f64, usize)> = items.iter().map(|x| (key(x), 0)).collect();
        reorder(items, &order_with_nan(&keys));
    } else {
        items.sort_by(|a, b| compare(key(a), key(b)));
    }
}

/// `array.sort((a, b) => key(a) - key(b) || tie(a) - tie(b))`, as
/// `sort_by_number`.
pub fn sort_by_number_then<T>(items: &mut [T], key: impl Fn(&T) -> f64, tie: impl Fn(&T) -> usize) {
    if items.len() < SHORT && items.iter().any(|x| key(x).is_nan()) {
        let keys: Vec<(f64, usize)> = items.iter().map(|x| (key(x), tie(x))).collect();
        reorder(items, &order_with_nan(&keys));
    } else {
        items.sort_by(|a, b| compare(key(a), key(b)).then_with(|| tie(a).cmp(&tie(b))));
    }
}

/// Moves `items[order[i]]` to `i` for each i.
#[cold]
#[inline(never)]
fn reorder<T>(items: &mut [T], order: &[usize]) {
    for i in 0..order.len() {
        // an item before i was swapped to where the order leads from there
        let mut from = order[i];
        while from < i {
            from = order[from];
        }
        items.swap(i, from);
    }
}

/// The indices of fewer than `SHORT` keys with a NaN in JavaScript's order.
/// Not generic, so that it is in the WebAssembly once.
#[cold]
#[inline(never)]
fn order_with_nan(keys: &[(f64, usize)]) -> Vec<usize> {
    let mut order: Vec<usize> = (0..keys.len()).collect();
    insertion_sort_by(&mut order, |&a, &b| {
        let d = keys[a].0 - keys[b].0;
        if d.is_nan() || d == 0.0 {
            keys[a].1 as f64 - keys[b].1 as f64
        } else {
            d
        }
    });
    order
}

/// `array.sort(compare)` for a comparator that may be inconsistent (< 0: a
/// first; > 0: b first; 0 or NaN: keep the order): a stable insertion sort
/// with a binary search, which never panics. It makes the comparisons V8
/// (12.4) makes for fewer than 64 items, so for those the order is
/// JavaScript's even when the comparator is inconsistent. For short lists:
/// the moves are quadratic in the length.
pub fn insertion_sort_by<T>(items: &mut [T], mut compare: impl FnMut(&T, &T) -> f64) {
    if items.len() < 2 {
        return;
    }
    // the run at the start, ascending or strictly descending
    let descending = compare(&items[1], &items[0]) < 0.0;
    let mut sorted = 2;
    while sorted < items.len() && (compare(&items[sorted], &items[sorted - 1]) < 0.0) == descending
    {
        sorted += 1;
    }
    if descending {
        items[..sorted].reverse();
    }
    for k in sorted..items.len() {
        let (mut left, mut right) = (0, k);
        while left < right {
            let mid = left + (right - left) / 2;
            if compare(&items[k], &items[mid]) < 0.0 {
                right = mid;
            } else {
                left = mid + 1;
            }
        }
        items[left..=k].rotate_right(1);
    }
}

/// `xs.reduce((s, x) => s + x, 0)`: a left fold from +0 (std's `Sum` starts
/// at -0).
pub fn sum(xs: impl IntoIterator<Item = f64>) -> f64 {
    xs.into_iter().fold(0.0, |s, x| s + x)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SPECIAL: [f64; 12] = [
        f64::NAN,
        -f64::NAN,
        f64::NEG_INFINITY,
        f64::INFINITY,
        -0.0,
        0.0,
        5e-324,
        -5e-324,
        f64::MAX,
        f64::MIN,
        1.0,
        1.0 + f64::EPSILON,
    ];

    fn random() -> impl FnMut() -> u64 {
        let mut s: u64 = 7;
        move || {
            s = s
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            s >> 33
        }
    }

    #[test]
    fn compare_is_the_sign_of_the_difference_and_a_total_preorder() {
        for a in SPECIAL {
            for b in SPECIAL {
                if !a.is_nan() && !b.is_nan() {
                    // (a NaN difference, of two equal infinities, keeps the order)
                    let d = a - b;
                    let sign = d.partial_cmp(&0.0).unwrap_or(Ordering::Equal);
                    assert_eq!(compare(a, b), sign, "{a} {b}");
                }
                assert_eq!(compare(a, b), compare(b, a).reverse(), "{a} {b}");
                for c in SPECIAL {
                    if compare(a, b).is_le() && compare(b, c).is_le() {
                        assert!(compare(a, c).is_le(), "{a} {b} {c}");
                    }
                }
            }
        }
    }

    #[test]
    fn sorts_numbers_and_keeps_equal_elements_in_order() {
        let mut v = vec![(3.0, 0), (1.0, 1), (3.0, 2), (2.0, 3), (1.0, 4)];
        let mut w = v.clone();
        let sorted = vec![(1.0, 1), (1.0, 4), (2.0, 3), (3.0, 0), (3.0, 2)];
        sort_by_number(&mut v, |a| a.0);
        assert_eq!(v, sorted);
        insertion_sort_by(&mut w, |a, b| a.0 - b.0);
        assert_eq!(w, sorted);
    }

    #[test]
    fn both_sorts_give_the_same_order_for_a_consistent_comparator() {
        let mut next = random();
        for n in 0..300 {
            // many ties, -0 beside +0, infinities
            let v: Vec<(f64, usize)> = (0..n)
                .map(|i| match next() % 20 {
                    k @ 0..=9 => (SPECIAL[2 + k as usize], i),
                    k => (k as f64, i),
                })
                .collect();
            let (mut a, mut b) = (v.clone(), v);
            sort_by_number(&mut a, |x| x.0);
            insertion_sort_by(&mut b, |x, y| x.0 - y.0);
            let order = |v: &[(f64, usize)]| v.iter().map(|x| x.1).collect::<Vec<_>>();
            assert_eq!(order(&a), order(&b), "n = {n}");
        }
    }

    /// The order V8's sort gives for `a - b` (the engine's port of it, up to
    /// 2026-12-25), as indices into the keys.
    #[test]
    fn inconsistent_comparators_keep_javascripts_order() {
        const NAN: f64 = f64::NAN;
        const INF: f64 = f64::INFINITY;
        let cases: [(&[f64], &[usize]); 3] = [
            (&[NAN, 1.0, 0.0], &[0, 2, 1]),
            (&[INF, 1.0, INF, 0.0], &[3, 1, 0, 2]),
            (&[3.0, NAN, 1.0, 2.0], &[0, 1, 2, 3]),
        ];
        for (keys, expected) in cases {
            let mut order: Vec<usize> = (0..keys.len()).collect();
            insertion_sort_by(&mut order, |&a, &b| keys[a] - keys[b]);
            assert_eq!(order, expected, "{keys:?}");
            let mut order: Vec<usize> = (0..keys.len()).collect();
            sort_by_number(&mut order, |&i| keys[i]);
            assert_eq!(order, expected, "{keys:?}");
        }
    }

    #[test]
    fn nan_comparisons_never_panic() {
        // NaN keys, with an inconsistent comparator for the insertion sort
        let mut next = random();
        for n in [2usize, 31, 64, 65, 200, 1000, 5000] {
            let mut v: Vec<f64> = (0..n)
                .map(|_| {
                    if next().is_multiple_of(8) {
                        f64::NAN
                    } else {
                        next() as f64
                    }
                })
                .collect();
            let (mut by_number, mut by_insertion) = (v.clone(), v.clone());
            sort_by_number(&mut by_number, |&x| x);
            insertion_sort_by(&mut by_insertion, |a, b| a - b);
            // permutations of the input
            let key = |x: &f64| x.to_bits();
            v.sort_by_key(key);
            for sorted in [&mut by_number, &mut by_insertion] {
                sorted.sort_by_key(key);
                assert_eq!(
                    v.iter().map(key).collect::<Vec<_>>(),
                    sorted.iter().map(key).collect::<Vec<_>>()
                );
            }
        }
    }
}
