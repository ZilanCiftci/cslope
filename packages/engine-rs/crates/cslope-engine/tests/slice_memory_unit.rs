//! The memory of a search that keeps the critical surface's slices only
//! (`SliceRetention::Critical`): the slices of a surface are freed before
//! the next one is evaluated, not when its batch is done. The first batch
//! can be thousands of surfaces, and WebAssembly memory never shrinks.
//!
//! The test counts the bytes the engine asks the allocator for, which are
//! the same in every run and on every machine (not the process's memory). It
//! is alone in its file: the count is of the whole process.
#![allow(clippy::disallowed_methods)]

mod common;

use cslope_engine::api::ctx::{RunCtx, SliceRetention};
use cslope_engine::model::build_slope::build_slope;
use cslope_engine::model::canonical::to_canonical_slope_definition;
use cslope_engine::model::slope::{AnalysisOptionsPatch, Slope};
use cslope_engine::model::solvers::analyse_slope;
use cslope_engine::types::SlopeDefinition;
use serde_json::{json, Value};
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};

/// The system's allocator with a count of the bytes in use and their peak.
struct Counting;

static IN_USE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

// SAFETY: every call is passed on to `System`; only counters are added.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let now = IN_USE.fetch_add(layout.size(), Ordering::Relaxed) + layout.size();
        PEAK.fetch_max(now, Ordering::Relaxed);
        System.alloc(layout)
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        IN_USE.fetch_sub(layout.size(), Ordering::Relaxed);
        System.dealloc(ptr, layout);
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

fn slope() -> Slope {
    let cases: Vec<Value> = common::verification_cases();
    let c = cases.into_iter().find(|c| c["id"] == "V001").unwrap();
    let def: SlopeDefinition = serde_json::from_value(c["definition"].clone()).unwrap();
    let mut slope = build_slope(&to_canonical_slope_definition(&def, None).unwrap()).unwrap();
    // (without a refinement the first pass, one batch, is the whole search)
    let options: AnalysisOptionsPatch = serde_json::from_value(json!({
        "method": "Bishop",
        "slices": 50,
        "iterations": 2000,
        "refinedIterations": 0,
    }))
    .unwrap();
    slope.update_analysis_options(&options).unwrap();
    slope
}

/// The most bytes in use during the analysis, over those before it.
fn peak(retention: SliceRetention) -> usize {
    let mut s = slope();
    let before = IN_USE.load(Ordering::Relaxed);
    PEAK.store(before, Ordering::Relaxed);
    let mut ctx = RunCtx {
        retention,
        ..RunCtx::default()
    };
    analyse_slope(&mut s, &mut ctx).unwrap().unwrap();
    assert!(s.search().len() > 1500, "a first batch of many surfaces");
    PEAK.load(Ordering::Relaxed) - before
}

#[test]
fn a_search_holds_the_slices_of_one_surface_at_a_time() {
    let all = peak(SliceRetention::All);
    let critical = peak(SliceRetention::Critical);
    // About 57 and 2.6 MB, the latter the surfaces themselves. With the
    // slices dropped after each batch the two were the same.
    assert!(
        10 * critical < all,
        "{critical} bytes at most with the critical slices only, {all} with all slices"
    );
}
