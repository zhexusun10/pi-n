//! Reconcile a single execution's estimate with the tree Git is about to
//! write. A probe is not a promise: a seed can vanish, or the selected slot
//! can require different files. Only Runtime owns the permit's lifetime.
use super::*;
use std::sync::Weak;

pub(super) struct Checkout {
    lease: Option<Lease>,
    denied: Option<Shortage>,
}

#[derive(Clone)]
pub(in crate::runtime) struct Ticket(Weak<Mutex<Checkout>>);

impl Permit {
    pub(super) fn new(lease: Lease) -> Self {
        Self {
            checkout: Arc::new(Mutex::new(Checkout {
                lease: Some(lease),
                denied: None,
            })),
        }
    }

    pub fn ticket(&self) -> Ticket {
        Ticket(Arc::downgrade(&self.checkout))
    }

    pub fn shortage(&self) -> Option<Shortage> {
        self.checkout
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .denied
            .clone()
    }
}

impl Ticket {
    pub fn check(&self, path: &Path, target: &str, indexed: bool) -> Result<(), String> {
        let checkout = self.0.upgrade().ok_or("Checkout reservation expired")?;
        let mut checkout = checkout.lock().unwrap_or_else(|e| e.into_inner());
        let lease = checkout
            .lease
            .as_mut()
            .ok_or("Checkout reservation already returned")?;
        // Even if a whole tree would physically fit, a discounted lease must
        // verify the actual delta before it can spend more than it reserved.
        let mut limit = lease.bytes;
        if indexed {
            if let Ok(dest) = Destination::probe(path.to_owned()) {
                limit = limit.min(dest.free.saturating_sub(HEADROOM));
            }
        }
        let required = workspace::checkout_requirement(path, target, indexed, limit)?;
        match lease.authorize(path, required) {
            Ok(()) => Ok(()),
            Err(shortage) => {
                // Release immediately so competing underfunded workers do not
                // all wait on one another until the driver processes Failed.
                checkout.lease = None;
                let error = match shortage.available {
                    Some(free) => workspace::checkout_shortage(path, shortage.required, free),
                    None => format!(
                        "Cannot check private workspace capacity at {}",
                        path.display()
                    ),
                };
                checkout.denied = Some(shortage);
                Err(error)
            }
        }
    }
}

impl Lease {
    fn authorize(&mut self, path: &Path, required: u64) -> Result<(), Shortage> {
        loop {
            let before = RELEASES.load(Ordering::Acquire);
            let dest = Destination::probe(path.to_owned())?;
            let same = self.volume == dest.volume;
            let own = if same { self.bytes } else { 0 };
            let mut held = RESERVED.lock().unwrap_or_else(|e| e.into_inner());
            if before != RELEASES.load(Ordering::Relaxed) {
                continue;
            }
            // Previously funded copies only recheck the physical floor. For
            // growth, subtract every other reservation, but not our own.
            let extra = required.saturating_sub(own);
            let available = if extra == 0 {
                dest.free
            } else {
                let pending = held.get(&dest.volume).copied().unwrap_or(0);
                dest.free.saturating_sub(pending.saturating_sub(own))
            };
            if available < HEADROOM || required > available - HEADROOM {
                // Return a refused worker's allowance in this same ledger
                // transaction. Otherwise two simultaneous upgrades could
                // each observe the other's old reservation and both fail.
                self.release_locked(&mut held);
                return Err(Shortage {
                    path: dest.path,
                    required: required.saturating_add(HEADROOM),
                    available: Some(available),
                });
            }
            if extra > 0 {
                *held.entry(dest.volume).or_default() += extra;
                if same {
                    self.bytes += extra;
                } else {
                    // A mounted slot may differ from its parent. Secure the
                    // actual destination before releasing the estimate.
                    drop(held);
                    *self = Lease {
                        volume: dest.volume,
                        bytes: required,
                    };
                }
            }
            return Ok(());
        }
    }
}

#[cfg(test)]
#[test]
fn concurrent_top_ups_grant_exactly_one_copy_and_return_both_leases() {
    use std::sync::Barrier;
    let volume = super::tests::volume();
    let free = HEADROOM + 34 * MIB;
    let estimate = Estimate {
        worktrees: "work".into(),
        snapshot: None,
        can_reuse: false,
        reuse: Default::default(),
        requested: MIN_COPY,
        costs: BTreeMap::from([("node".into(), MIN_COPY)]),
    };
    TEST_SPACE.set(Some((volume, free)));
    let mut leases = [
        estimate.reserve().unwrap().remaining,
        estimate.reserve().unwrap().remaining,
    ];
    TEST_SPACE.set(None);
    let barrier = Barrier::new(2);
    std::thread::scope(|scope| {
        for lease in &mut leases {
            let barrier = &barrier;
            scope.spawn(move || {
                TEST_SPACE.set(Some((volume, free)));
                barrier.wait();
                let result = lease.authorize(Path::new("work"), 32 * MIB);
                assert_eq!(result.is_ok(), lease.bytes == 32 * MIB);
            });
        }
    });
    assert_eq!(leases.iter().filter(|lease| lease.bytes > 0).count(), 1);
    assert_eq!(RESERVED.lock().unwrap()[&volume], 32 * MIB);
    drop(leases);
    assert!(!RESERVED.lock().unwrap().contains_key(&volume));
}
