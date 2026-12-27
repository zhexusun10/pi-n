//! Read-only connections are leased exclusively, never shared during a query.
//! Cache idle handles only: a slow replay must not queue unrelated HTTP reads.
use super::Store;
use std::{
    ops::Deref,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, Weak},
};
use uuid::Uuid;

const MAX_IDLE: usize = 4;

#[derive(Default)]
struct Idle {
    identity: Option<u128>,
    generation: Uuid,
    stores: Vec<Store>,
}

pub(crate) struct ReaderPool {
    path: PathBuf,
    idle: Arc<Mutex<Idle>>,
}

pub(crate) struct Reader {
    store: Option<Store>,
    generation: Uuid,
    idle: Weak<Mutex<Idle>>,
}

pub(crate) fn db_file_id(path: &Path) -> Option<u128> {
    let meta = std::fs::metadata(path).ok()?;
    crate::workspace_metadata::file_identity(path, &meta)
        .ok()
        .map(|(id, _)| id)
}

impl ReaderPool {
    pub(crate) fn new(path: PathBuf) -> Self {
        Self {
            path,
            idle: Default::default(),
        }
    }

    pub(crate) fn checkout(&self) -> Result<Reader, String> {
        let id = db_file_id(&self.path);
        let (generation, cached, retired) = {
            let mut idle = self.idle.lock().unwrap_or_else(|e| e.into_inner());
            if id.is_some() && idle.identity == id {
                (idle.generation, idle.stores.pop(), Vec::new())
            } else {
                idle.identity = id;
                idle.generation = Uuid::new_v4();
                (idle.generation, None, std::mem::take(&mut idle.stores))
            }
        };
        // Release the old WAL/SHM handles before opening a replacement DB.
        drop(retired);
        let store = match cached {
            Some(mut store) => {
                let cookie = super::schema::validate(&store.connection, store.checked_schema)?;
                store.checked_schema = Some(cookie);
                store
            }
            None => {
                let store = Store::open_reader(&self.path)?;
                if id.is_some() && db_file_id(&self.path) != id {
                    return Err("History database changed while opening a reader".into());
                }
                store
            }
        };
        Ok(Reader {
            store: Some(store),
            generation,
            idle: Arc::downgrade(&self.idle),
        })
    }
}

impl Reader {
    /// A replacement database can contain the same Run ID and event sequence.
    /// Keep the cache key opaque and pinned to this lease, not the current path.
    pub(crate) fn generation(&self) -> Uuid {
        self.generation
    }

    /// Search uses its own prepared queries, never the version observer's
    /// connection. Only read-only leases expose their SQLite handle.
    pub(crate) fn database(&self) -> &rusqlite::Connection {
        &self.connection
    }

    pub(crate) fn standalone(path: &Path) -> Result<Self, String> {
        Ok(Self {
            store: Some(Store::open_reader(path)?),
            generation: Uuid::new_v4(),
            idle: Weak::new(),
        })
    }
}

impl Deref for Reader {
    type Target = Store;
    fn deref(&self) -> &Store {
        self.store.as_ref().expect("checked-out history reader")
    }
}

impl Drop for Reader {
    fn drop(&mut self) {
        if std::thread::panicking() || !self.connection.is_autocommit() {
            return;
        }
        let Some(pool) = self.idle.upgrade() else {
            return;
        };
        let mut idle = pool.lock().unwrap_or_else(|e| e.into_inner());
        if idle.identity.is_some() && idle.generation == self.generation && idle.stores.len() < MAX_IDLE
        {
            idle.stores.push(self.store.take().unwrap());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reader_pool_reuses_exclusive_handles_without_pinning_a_snapshot() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("events.sqlite");
        let writer = Store::open(&path).unwrap();
        let pool = ReaderPool::new(path);
        let reader = pool.checkout().unwrap();
        let generation = reader.generation();
        assert!(reader.connection.execute("DELETE FROM events", []).is_err());
        assert!(!reader.contains_run("new").unwrap());
        let others: Vec<_> = (0..MAX_IDLE + 1)
            .map(|_| pool.checkout().unwrap())
            .collect();
        assert!(pool.idle.lock().unwrap().stores.is_empty());
        drop(others);
        drop(reader);
        assert_eq!(pool.idle.lock().unwrap().stores.len(), MAX_IDLE);
        writer
            .connection
            .execute(
                "INSERT INTO events(run_id,timestamp,payload,kind) VALUES('new',1,'{}','paused')",
                [],
            )
            .unwrap();
        let reader = pool.checkout().unwrap();
        assert_eq!(reader.generation(), generation);
        assert!(reader.contains_run("new").unwrap());
        assert_eq!(pool.idle.lock().unwrap().stores.len(), MAX_IDLE - 1);
        reader.connection.execute_batch("BEGIN").unwrap();
        drop(reader);
        assert_eq!(pool.idle.lock().unwrap().stores.len(), MAX_IDLE - 1);
    }

    #[test]
    fn reader_pool_does_not_reuse_a_connection_after_a_format_change() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("events.sqlite");
        let writer = Store::open(&path).unwrap();
        let pool = ReaderPool::new(path);
        drop(pool.checkout().unwrap());
        writer.connection.pragma_update(None, "user_version", 999).unwrap();
        assert!(pool.checkout().is_err());
        assert!(pool.idle.lock().unwrap().stores.is_empty());
    }

    #[test]
    fn reader_pool_discards_stale_files_and_never_recreates_a_missing_database() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("events.sqlite");
        drop(Store::open(&path).unwrap());
        let pool = ReaderPool::new(path.clone());
        let generation = pool.checkout().unwrap().generation();
        // Windows refuses to rename an open SQLite database. Preserve the
        // cached identity while releasing the OS file handle.
        #[cfg(windows)]
        {
            pool.idle.lock().unwrap().stores[0].connection =
                rusqlite::Connection::open_in_memory().unwrap();
        }
        std::fs::rename(&path, root.path().join("original.sqlite")).unwrap();
        assert!(pool.checkout().is_err());
        assert!(!path.exists());
        assert!(pool.idle.lock().unwrap().stores.is_empty());
        for suffix in ["-wal", "-shm", "-journal"] {
            let file = root.path().join(format!("events.sqlite{suffix}"));
            if file.exists() {
                std::fs::rename(file, root.path().join(format!("original.sqlite{suffix}"))).unwrap();
            }
        }
        std::fs::write(&path, b"not a database").unwrap();
        assert!(pool.checkout().is_err());
        std::fs::remove_file(&path).unwrap();
        drop(Store::open(&path).unwrap());
        assert_ne!(pool.checkout().unwrap().generation(), generation);
    }
}
