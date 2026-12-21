//! Share a gate only while callers still hold it. Each owner has its own
//! table and chooses its own keys; equal keys in different tables never meet.
//! Return handles, not guards: never wait on a gate under the table lock.
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex, MutexGuard, Weak},
};

#[derive(Default)]
pub(crate) struct KeyedGates<K, G = Mutex<()>>(Mutex<BTreeMap<K, Weak<G>>>);

impl<K: Ord, G: Default> KeyedGates<K, G> {
    pub(crate) const fn new() -> Self {
        Self(Mutex::new(BTreeMap::new()))
    }

    fn live(&self) -> Result<MutexGuard<'_, BTreeMap<K, Weak<G>>>, String> {
        let mut entries = self.0.lock().map_err(|e| e.to_string())?;
        entries.retain(|_, gate| gate.strong_count() > 0);
        Ok(entries)
    }

    fn resolve(entry: &mut Weak<G>) -> Arc<G> {
        entry.upgrade().unwrap_or_else(|| {
            let gate = Arc::new(G::default());
            *entry = Arc::downgrade(&gate);
            gate
        })
    }

    pub(crate) fn get(&self, key: K) -> Result<Arc<G>, String> {
        Ok(Self::resolve(self.live()?.entry(key).or_default()))
    }

    /// Preserve the caller's order and sweep unused keys once per batch.
    pub(crate) fn get_many(&self, keys: &[K]) -> Result<Vec<Arc<G>>, String>
    where
        K: Clone,
    {
        let mut entries = self.live()?;
        Ok(keys
            .iter()
            .map(|key| Self::resolve(entries.entry(key.clone()).or_default()))
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_keys_share_only_their_own_gate_and_expire_after_the_last_handle() {
        let gates = KeyedGates::<&str>::new();
        let other = KeyedGates::<&str>::new();
        let first = gates.get("one").unwrap();
        let old = Arc::downgrade(&first);
        let guard = first.lock().unwrap();
        let batch = gates.get_many(&["two", "one", "one"]).unwrap();
        assert!(Arc::ptr_eq(&batch[1], &first) && Arc::ptr_eq(&batch[2], &first));
        assert!(batch[1].try_lock().is_err());
        assert!(batch[0].try_lock().is_ok());
        assert!(other.get("one").unwrap().try_lock().is_ok());

        drop(guard);
        drop(first);
        assert!(Arc::ptr_eq(&batch[1], &gates.get("one").unwrap()));
        drop(batch);
        assert!(old.upgrade().is_none());
        let _next = gates.get("three").unwrap();
        assert_eq!(gates.0.lock().unwrap().len(), 1);
    }
}
