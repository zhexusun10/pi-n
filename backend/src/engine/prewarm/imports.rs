//! CPU/IO admission for speculative Pi SDK imports, not process lifetime
//! or Run parallelism. The role pools still decide identity and ownership.
//! Only the existing preparation threads can queue here. No user request
//! waits for an unrelated role and an active process is never preempted.
use std::{
    collections::VecDeque,
    sync::{Condvar, Mutex},
    time::{Duration, Instant},
};

pub(crate) static SDK: Budget = Budget::new();

struct Waiter {
    id: u64,
    priority: bool,
    yielded: bool,
}

struct State {
    active: usize,
    next: u64,
    waiting: VecDeque<Waiter>,
}

impl State {
    // Keep arrival order intact until a speculative import actually starts.
    // Cancellation and foreground handoff do not consume a background turn.
    fn admit_background(&mut self, id: Option<u64>) -> bool {
        if self.active != 0 {
            return false;
        }
        let mut queue = self.waiting.iter_mut();
        let Some(head) = queue.next() else {
            return id.is_none(); // cache seed
        };
        if !head.priority && !head.yielded {
            if let Some(refill) = queue.find(|entry| entry.priority) {
                if id != Some(refill.id) {
                    return false;
                }
                head.yielded = true;
                return true;
            }
        }
        id == Some(head.id)
    }
}

pub(crate) struct Budget {
    state: Mutex<State>,
    changed: Condvar,
}

#[must_use]
pub(crate) struct Import<'a>(&'a Budget);

impl Drop for Import<'_> {
    fn drop(&mut self) {
        self.0
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active -= 1;
        self.0.changed.notify_all();
    }
}

impl Budget {
    const fn new() -> Self {
        Self {
            state: Mutex::new(State {
                active: 0,
                next: 0,
                waiting: VecDeque::new(),
            }),
            changed: Condvar::new(),
        }
    }

    pub(crate) fn foreground(&self) -> Import<'_> {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).active += 1;
        Import(self)
    }

    // Wake an exact in-flight handoff or a stale ticket. The predicates
    // below read atomics only; never hold a role lock while entering here.
    pub(crate) fn wake(&self) {
        let _guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        self.changed.notify_all();
    }

    // The single speculative Graph cache seed is not a session spare.
    // Start it only when no role is queued. An actual Graph request uses
    // the foreground path and never waits for this permission.
    pub(crate) fn seed(
        &self,
        label: &'static str,
        cancelled: impl Fn() -> bool,
    ) -> Option<Import<'_>> {
        self.acquire(label, false, cancelled, None)
    }

    pub(crate) fn prepare(
        &self,
        label: &'static str,
        depleted: bool,
        cancelled: impl Fn() -> bool,
        claimed: impl Fn() -> bool,
    ) -> Option<Import<'_>> {
        self.acquire(label, depleted, cancelled, Some(&claimed))
    }

    fn acquire(
        &self,
        label: &'static str,
        depleted: bool,
        cancelled: impl Fn() -> bool,
        claimed: Option<&dyn Fn() -> bool>,
    ) -> Option<Import<'_>> {
        let start = Instant::now();
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let id = claimed.map(|_| {
            state.next += 1;
            let id = state.next;
            state.waiting.push_back(Waiter {
                id,
                priority: depleted,
                yielded: false,
            });
            id
        });
        loop {
            if cancelled() {
                if let Some(id) = id {
                    state.waiting.retain(|entry| entry.id != id);
                }
                self.changed.notify_all();
                return None;
            }
            let demand = claimed.is_some_and(|is_claimed| is_claimed());
            if demand || state.admit_background(id) {
                if let Some(id) = id {
                    state.waiting.retain(|entry| entry.id != id);
                }
                state.active += 1;
                drop(state);
                let permit = Import(self);
                if crate::trace_enabled() {
                    eprintln!(
                        "[Pi^n] [SdkImport] role={label} claimed={demand} wait_ms={}",
                        start.elapsed().as_millis()
                    );
                }
                return Some(permit);
            }
            // Generation changes and native shutdown can also happen
            // outside the pool. Bound the time a stale waiter can linger.
            state = self
                .changed
                .wait_timeout(state, Duration::from_millis(50))
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        sync::atomic::{AtomicBool, Ordering},
        thread,
    };

    fn queued(budget: &Budget, expected: usize) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while budget.state.lock().unwrap().waiting.len() != expected {
            assert!(
                Instant::now() < deadline,
                "preparation did not reach the queue"
            );
            thread::yield_now();
        }
    }

    #[test]
    fn a_claim_bypasses_the_queue_but_refills_wait_for_every_foreground_import() {
        let budget = Budget::new();
        let first = budget.prepare("first", false, || false, || false).unwrap();
        let claimed = AtomicBool::new(false);
        thread::scope(|scope| {
            let next = scope.spawn(|| budget.prepare("next", false, || false, || false).unwrap());
            queued(&budget, 1);
            let home = scope.spawn(|| {
                budget
                    .prepare("home", false, || false, || claimed.load(Ordering::Acquire))
                    .unwrap()
            });
            queued(&budget, 2);
            let foreground = budget.foreground();
            claimed.store(true, Ordering::Release);
            budget.wake();
            queued(&budget, 1);
            let granted = home.join().unwrap();
            drop(first);
            drop(granted);
            assert_eq!(budget.state.lock().unwrap().active, 1);
            assert!(!next.is_finished());
            drop(foreground);
            drop(next.join().unwrap());
        });
        assert_eq!(budget.state.lock().unwrap().active, 0);
    }

    #[test]
    fn empty_stock_gets_one_turn_before_an_older_speculative_role() {
        let budget = Budget::new();
        thread::scope(|scope| {
            let busy = budget.foreground();
            let (tx, rx) = std::sync::mpsc::channel();
            let gate = &budget;
            let submit = |role, depleted| {
                let tx = tx.clone();
                scope.spawn(move || {
                    let permit = gate.prepare(role, depleted, || false, || false).unwrap();
                    tx.send((role, permit)).unwrap();
                });
            };
            submit("Planner", false);
            queued(&budget, 1);
            submit("Direct", true);
            queued(&budget, 2);
            assert!(rx.try_recv().is_err());
            drop(busy);
            let (role, first) = rx.recv_timeout(Duration::from_secs(5)).unwrap();
            assert_eq!(role, "Direct");
            submit("again", true);
            queued(&budget, 2);
            drop(first);
            for expected in ["Planner", "again"] {
                assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap().0, expected);
            }
        });
    }

    #[test]
    fn a_cancelled_or_foreground_startup_does_not_spend_the_refill_turn() {
        for claimed in [false, true] {
            let budget = Budget::new();
            let timeout = Duration::from_secs(5);
            let release = AtomicBool::new(false);
            thread::scope(|scope| {
                let busy = budget.foreground();
                let (order, rx) = std::sync::mpsc::channel();
                let gate = &budget;
                let planner = order.clone();
                scope.spawn(move || {
                    let _permit = gate.prepare("Planner", false, || false, || false).unwrap();
                    planner.send("Planner").unwrap();
                });
                queued(&budget, 1);
                let first = scope.spawn(|| {
                    budget.prepare(
                        "Direct",
                        true,
                        || !claimed && release.load(Ordering::Acquire),
                        || claimed && release.load(Ordering::Acquire),
                    )
                });
                queued(&budget, 2);
                release.store(true, Ordering::Release);
                budget.wake();
                assert_eq!(first.join().unwrap().is_some(), claimed);
                scope.spawn(move || {
                    let _permit = gate.prepare("Direct", true, || false, || false).unwrap();
                    order.send("Direct").unwrap();
                });
                queued(&budget, 2);
                drop(busy);
                assert_eq!(
                    rx.recv_timeout(timeout).unwrap(),
                    "Direct",
                    "claimed={claimed}"
                );
                assert_eq!(rx.recv_timeout(timeout).unwrap(), "Planner");
            });
        }
    }

    #[test]
    fn graph_cache_seed_cannot_delay_an_already_queued_role() {
        let budget = Budget::new();
        thread::scope(|scope| {
            let first = budget.foreground();
            let (entered, waiting) = std::sync::mpsc::channel();
            let (order, next) = std::sync::mpsc::channel();
            let gate = &budget;
            let seeded = order.clone();
            scope.spawn(move || {
                let _permit = gate
                    .seed("GraphRuntime", || {
                        let _ = entered.send(());
                        false
                    })
                    .unwrap();
                seeded.send("seed").unwrap();
            });
            waiting.recv_timeout(Duration::from_secs(5)).unwrap();
            scope.spawn(move || {
                let _permit = gate.prepare("Planner", false, || false, || false).unwrap();
                order.send("Planner").unwrap();
            });
            queued(&budget, 1);
            drop(first);
            assert_eq!(
                next.recv_timeout(Duration::from_secs(5)).unwrap(),
                "Planner"
            );
            assert_eq!(next.recv_timeout(Duration::from_secs(5)).unwrap(), "seed");
        });
    }

    #[test]
    fn speculative_roles_start_in_order_and_do_not_overlap() {
        let budget = Budget::new();
        thread::scope(|scope| {
            let busy = budget.foreground();
            let (tx, rx) = std::sync::mpsc::channel();
            for (index, role) in ["Direct", "Planner"].into_iter().enumerate() {
                let tx = tx.clone();
                let gate = &budget;
                scope.spawn(move || {
                    let permit = gate.prepare(role, false, || false, || false).unwrap();
                    tx.send((role, permit)).unwrap();
                });
                queued(&budget, index + 1);
            }
            drop(busy);
            let (role, first) = rx.recv_timeout(Duration::from_secs(5)).unwrap();
            assert_eq!(role, "Direct");
            assert_eq!(budget.state.lock().unwrap().active, 1);
            assert!(rx.try_recv().is_err());
            drop(first);
            assert_eq!(
                rx.recv_timeout(Duration::from_secs(5)).unwrap().0,
                "Planner"
            );
        });
        assert_eq!(budget.state.lock().unwrap().active, 0);
    }

    #[test]
    fn cancelled_queue_head_never_runs_or_blocks_the_next_spare() {
        let budget = Budget::new();
        let cancelled = AtomicBool::new(false);
        thread::scope(|scope| {
            let busy = budget.foreground();
            let stale = scope.spawn(|| {
                budget.prepare(
                    "stale",
                    false,
                    || cancelled.load(Ordering::Acquire),
                    || false,
                )
            });
            queued(&budget, 1);
            let next = scope.spawn(|| budget.prepare("next", false, || false, || false).unwrap());
            queued(&budget, 2);
            cancelled.store(true, Ordering::Release);
            budget.wake();
            queued(&budget, 1);
            assert!(stale.join().unwrap().is_none());
            drop(busy);
            drop(next.join().unwrap());
        });
        assert!(budget.state.lock().unwrap().waiting.is_empty());
    }
}
