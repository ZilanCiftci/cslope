//! A way to stop the division into regions from outside (it is not part of
//! jsts). The division of a model with hundreds of mutually crossing
//! boundaries takes seconds to minutes (issue #269), and a caller with a
//! time limit or an interrupt (the Python package's sheet drawing) must be
//! able to end it.
//!
//! The check is kept per thread for the time of one call (`with_check`),
//! instead of being passed through every function of the port: the long
//! loops call `tick`, which does nothing when no check is set, so every
//! other caller computes exactly as before.

use super::algorithm::{JtsError, JtsResult};
use std::cell::{Cell, RefCell};
use std::rc::Rc;

/// The check is asked once in this many ticks (a tick is one pair of
/// chains, one segment, one ring or one face: from a tenth of a
/// microsecond to a few tens of them).
const TICKS_PER_CHECK: u32 = 1024;

thread_local! {
    /// True while a check is set and has not stopped the work yet.
    static ACTIVE: Cell<bool> = const { Cell::new(false) };
    /// True once the check has answered that the work must stop.
    static STOPPED: Cell<bool> = const { Cell::new(false) };
    static TICKS: Cell<u32> = const { Cell::new(0) };
    static CHECK: RefCell<Option<Rc<dyn Fn() -> bool>>> = const { RefCell::new(None) };
}

/// Runs `f` with `check` asked now and then by the long loops under it;
/// once it returns true they end with `JtsError::Cancelled` (and the check
/// is not asked again). The state before the call is restored after it.
pub fn with_check<T>(check: Rc<dyn Fn() -> bool>, f: impl FnOnce() -> T) -> T {
    struct Restore {
        check: Option<Rc<dyn Fn() -> bool>>,
        active: bool,
        stopped: bool,
        ticks: u32,
    }
    impl Drop for Restore {
        fn drop(&mut self) {
            CHECK.set(self.check.take());
            ACTIVE.set(self.active);
            STOPPED.set(self.stopped);
            TICKS.set(self.ticks);
        }
    }
    let _restore = Restore {
        check: CHECK.replace(Some(check)),
        active: ACTIVE.replace(true),
        stopped: STOPPED.replace(false),
        ticks: TICKS.replace(0),
    };
    f()
}

/// One step of a long loop: `Err(JtsError::Cancelled)` when the check set
/// by `with_check` says, or has said, that the work must stop.
#[inline]
pub fn tick() -> JtsResult<()> {
    if !ACTIVE.get() {
        return if STOPPED.get() {
            Err(JtsError::Cancelled)
        } else {
            Ok(())
        };
    }
    let ticks = TICKS.get() + 1;
    if ticks < TICKS_PER_CHECK {
        TICKS.set(ticks);
        return Ok(());
    }
    TICKS.set(0);
    ask()
}

#[cold]
fn ask() -> JtsResult<()> {
    let Some(check) = CHECK.with_borrow(|c| c.clone()) else {
        return Ok(());
    };
    // Not active while the check runs: it may run foreign code (a signal
    // handler of the caller) that divides another model on this thread.
    ACTIVE.set(false);
    let stop = check();
    if stop {
        STOPPED.set(true);
        Err(JtsError::Cancelled)
    } else {
        ACTIVE.set(true);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ticks_pass_without_a_check_and_stop_once_the_check_says_so() {
        for _ in 0..10 * TICKS_PER_CHECK {
            assert_eq!(tick(), Ok(()));
        }
        let asked = Rc::new(Cell::new(0u32));
        let count = asked.clone();
        let result = with_check(
            Rc::new(move || {
                count.set(count.get() + 1);
                count.get() == 3
            }),
            || {
                let mut passed = 0u32;
                while tick().is_ok() {
                    passed += 1;
                }
                // stopped for good, and the check is not asked again
                assert_eq!(tick(), Err(JtsError::Cancelled));
                passed
            },
        );
        assert_eq!(result, 3 * TICKS_PER_CHECK - 1);
        assert_eq!(asked.get(), 3);
        // outside the call nothing is stopped
        assert_eq!(tick(), Ok(()));
    }
}
