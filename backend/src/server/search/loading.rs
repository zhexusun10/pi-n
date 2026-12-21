//! Search cache fills. The index owns the data_version observer; a query leases
//! its own read-only connection lazily, only if it actually needs SQLite rows.
use super::*;
use std::sync::Weak;

#[derive(Hash, Eq, PartialEq)]
pub(super) enum Key {
    Run(String),
    Execution(String),
    Planner(String),
}

type Gate = Mutex<()>;
pub(super) type Loads = HashMap<Key, Weak<Gate>>;

enum Lookup<T> {
    Hit(T),
    Miss(Arc<Gate>),
}

#[derive(Clone, Copy)]
pub(super) struct Run<'a> {
    pub id: &'a str,
    pub revision: Option<(i64, i64)>,
}

impl Run<'_> {
    pub(super) fn current(&self, index: &SearchIndex) -> bool {
        index.run_revision(self.id) == self.revision
    }
}

fn normalized(texts: Vec<String>) -> (Arc<[String]>, usize) {
    let texts: Arc<[String]> = texts
        .into_iter()
        .map(|text| normalize_whitespace(&text))
        .filter(|text| !text.is_empty())
        .collect();
    let bytes =
        texts.iter().map(String::capacity).sum::<usize>() + std::mem::size_of_val(texts.as_ref());
    (texts, bytes)
}

impl SearchRead<'_> {
    fn database(&mut self) -> Result<&Connection, String> {
        if self.database.is_none() {
            let (path, identity) = self.read(|index| (index.path.clone(), index.identity))?;
            let root = path.parent().ok_or("Missing history database directory")?;
            let db = history_reader(root)?;
            if identity.is_some() && db_file_id(&path) != identity {
                return Err("History database changed during search".into());
            }
            self.database = Some(db);
        }
        Ok(self.database.as_ref().unwrap().database())
    }

    /// Never wait for a cold loader under the shared mutex. A waiter checks
    /// the cache and the Run revision again, not the initiating query's result.
    fn cached<T>(
        &mut self,
        key: impl FnOnce() -> Key,
        hit: impl Fn(&mut SearchIndex) -> Option<T>,
        load: impl FnOnce(&mut Self, Option<i64>) -> Result<T, String>,
    ) -> Result<T, String> {
        let gate = self.read(|index| {
            if let Some(value) = hit(index) {
                return Lookup::Hit(value);
            }
            if index.loads.len() >= 64 {
                index.loads.retain(|_, gate| gate.strong_count() != 0);
            }
            let slot = index.loads.entry(key()).or_default();
            Lookup::Miss(slot.upgrade().unwrap_or_else(|| {
                let gate = Arc::new(Mutex::new(()));
                *slot = Arc::downgrade(&gate);
                gate
            }))
        })?;
        let gate = match gate {
            Lookup::Miss(gate) => gate,
            Lookup::Hit(value) => return Ok(value),
        };
        let _guard = gate.lock().unwrap_or_else(|e| e.into_inner());
        let (cached, version) = self.read(|index| (hit(index), index.data_version))?;
        if let Some(value) = cached {
            return Ok(value);
        }
        load(self, version)
    }

    pub(super) fn run_data<'r>(
        &mut self,
        id: &'r str,
    ) -> Result<Option<(Run<'r>, Arc<RunSearchData>)>, String> {
        self.load_run(id, load_run_search_data)
    }

    fn load_run<'r>(
        &mut self,
        id: &'r str,
        extract: impl FnOnce(&Connection, &str) -> Result<Option<RunSearchData>, String>,
    ) -> Result<Option<(Run<'r>, Arc<RunSearchData>)>, String> {
        self.cached(
            || Key::Run(id.to_owned()),
            |index| {
                let Some(revision) = index.run_revision(id) else {
                    return Some(None);
                };
                let entry = index
                    .runs
                    .get_mut(id)
                    .filter(|entry| entry.max_sequence == revision.0)?;
                index.clock = index.clock.wrapping_add(1);
                entry.last_used = index.clock;
                let data = entry.data.clone();
                index.cache_hits = index.cache_hits.wrapping_add(1);
                Some(Some((
                    Run {
                        id,
                        revision: Some(revision),
                    },
                    data,
                )))
            },
            |query, _| {
                let Some(revision) = query.read(|index| index.run_revision(id))? else {
                    return Ok(None);
                };
                let run = Run {
                    id,
                    revision: Some(revision),
                };
                // A damaged fork can recover without a new business event. Never
                // cache an absent/failed extraction as a successful empty Run.
                let Some(data) = extract(query.database()?, id)?.map(Arc::new) else {
                    return Ok(None);
                };
                let bytes = data.approx_bytes() + id.len() + std::mem::size_of::<CachedRunEntry>();
                query.read(|index| {
                    if !run.current(index) {
                        return None;
                    }
                    index.cache_run(id, revision.0, data.clone(), bytes);
                    Some((run, data))
                })
            },
        )
    }

    pub(super) fn execution_texts(
        &mut self,
        run: Run<'_>,
        target: &ExecSearchTarget,
    ) -> Result<Arc<[String]>, String> {
        let id = target.execution_id.as_str();
        let end = target.end_offset;
        // Edits only require the retained prefix. Otherwise the terminal
        // event is a lower bound: late log appends can extend that output.
        let required = end.unwrap_or(target.recorded_bytes);
        self.cached(
            || Key::Execution(id.to_owned()),
            |index| {
                if !run.current(index) {
                    return Some(Arc::default());
                }
                let entry = index.executions.get(id)?;
                if entry.run_id != run.id
                    || entry.end_offset != end
                    || entry.log_bytes < required
                    || entry.data_version != index.data_version
                {
                    return None;
                }
                Some(index.execution_hit(id, index.data_version))
            },
            |query, version| {
                let Some(bytes) = query_execution_log_bytes(query.database()?, run.id, id)
                    .filter(|bytes| *bytes >= required)
                else {
                    return Ok(Arc::default());
                };
                if let Some(hit) = query.read(|index| {
                    if !run.current(index) {
                        return Some(Arc::default());
                    }
                    let entry = index.executions.get(id)?;
                    (entry.run_id == run.id && entry.end_offset == end && entry.log_bytes == bytes)
                        .then(|| index.execution_hit(id, version))
                })? {
                    return Ok(hit);
                }
                let texts = if bytes == 0 {
                    Vec::new()
                } else {
                    // Read exactly the committed prefix whose length we observed.
                    let end = Some(end.unwrap_or(bytes));
                    let Ok(texts) =
                        extract_execution_assistant_texts(query.database()?, run.id, id, end)
                    else {
                        return Ok(Arc::default());
                    };
                    texts
                };
                let (texts, weight) = normalized(texts);
                let weight =
                    weight + id.len() + run.id.len() + std::mem::size_of::<CachedExecutionTexts>();
                query.read(|index| {
                    if !run.current(index) {
                        return Arc::default();
                    }
                    // A concurrent sync may have observed a log-only append. Never
                    // stamp an older prefix with that newer connection version.
                    if version == index.data_version {
                        index.cache_execution(run.id, id, end, bytes, texts.clone(), weight);
                    }
                    texts
                })
            },
        )
    }

    pub(super) fn planner_texts(
        &mut self,
        run: Run<'_>,
        root: &Path,
        id: &str,
        end_offset: Option<u64>,
        check_disk: bool,
    ) -> Result<Arc<[String]>, String> {
        if end_offset == Some(0) {
            // An unresolved prefix authorizes neither the old cache nor disk.
            return Ok(Arc::default());
        }
        self.cached(
            || Key::Planner(id.to_owned()),
            |index| {
                if !run.current(index) {
                    return Some(Arc::default());
                }
                let entry = index.planners.get(id)?;
                if check_disk
                    || entry.end_offset != end_offset
                    || entry.data_version.is_none()
                    || entry.data_version != index.data_version
                {
                    return None;
                }
                Some(index.planner_hit(id, index.data_version))
            },
            |query, version| {
                // A failed refresh must not leave stale text fast-hit eligible.
                query.read(|index| {
                    if let Some(entry) = index.planners.get_mut(id) {
                        entry.data_version = None;
                    }
                })?;
                if !is_valid_planning_id(id) {
                    return Ok(Arc::default());
                }
                let candidate = root.join(id).join("planner.jsonl");
                let Ok(Some(path)) = crate::path_safety::real_child_path(root, &candidate, true)
                else {
                    return Ok(Arc::default());
                };
                let Ok(meta) = fs::metadata(&path) else {
                    return Ok(Arc::default());
                };
                let len = end_offset.unwrap_or(u64::MAX).min(meta.len());
                let modified = meta.modified().ok();
                if let Some(hit) = query.read(|index| {
                    if !run.current(index) {
                        return Some(Arc::default());
                    }
                    let entry = index.planners.get(id)?;
                    (entry.end_offset == end_offset
                        && entry.len == len
                        && entry.modified == modified)
                        .then(|| index.planner_hit(id, version))
                })? {
                    return Ok(hit);
                }
                let texts = if len == 0 || len > MAX_LOG_FILE_BYTES {
                    Vec::new()
                } else {
                    let Ok(texts) = fs::File::open(&path)
                        .and_then(|file| extract_planner_assistant_texts(file, len))
                    else {
                        return Ok(Arc::default());
                    };
                    texts
                };
                let (texts, weight) = normalized(texts);
                let weight = weight + id.len() + std::mem::size_of::<CachedPlannerTexts>();
                query.read(|index| {
                    if !run.current(index) {
                        return Arc::default();
                    }
                    if version == index.data_version {
                        index.cache_planner(id, end_offset, len, modified, texts.clone(), weight);
                    }
                    texts
                })
            },
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_same_key_waits_outside_the_index_and_shares_the_loaded_entry() {
        use std::time::{Duration, Instant};
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("events.sqlite");
        let writer = crate::store::Store::open(&path).unwrap();
        let mut state = Snapshot {
            run_id: "same".into(),
            ..Default::default()
        };
        writer
            .append(&mut state, EventKind::Paused { paused: true })
            .unwrap();
        let index = Mutex::new(SearchIndex::open(&path).unwrap());
        index.lock().unwrap().sync_db_version().unwrap();
        let timeout = Duration::from_secs(5);
        let (started, wait) = std::sync::mpsc::channel();
        let (resume, blocked) = std::sync::mpsc::channel();
        std::thread::scope(|scope| {
            let shared = &index;
            let first = scope.spawn(move || {
                SearchRead::new(shared)
                    .load_run("same", |db, id| {
                        started.send(()).unwrap();
                        blocked.recv_timeout(timeout).unwrap();
                        load_run_search_data(db, id)
                    })
                    .unwrap()
                    .unwrap()
                    .1
            });
            wait.recv_timeout(timeout).unwrap();
            let second = scope.spawn(move || {
                let mut query = SearchRead::new(shared);
                let (_, data) = query.run_data("same").unwrap().unwrap();
                assert!(query.database.is_none());
                data
            });
            let deadline = Instant::now() + timeout;
            let key = Key::Run("same".into());
            while index.lock().unwrap().loads[&key].strong_count() < 2 {
                assert!(Instant::now() < deadline);
                std::thread::yield_now();
            }
            resume.send(()).unwrap();
            assert!(Arc::ptr_eq(&first.join().unwrap(), &second.join().unwrap()));
        });
    }

    #[test]
    fn search_cold_extraction_allows_another_run_and_rejects_a_retired_result() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("events.sqlite");
        let writer = crate::store::Store::open(&path).unwrap();
        for id in ["loading", "other"] {
            let mut state = Snapshot {
                run_id: id.into(),
                ..Default::default()
            };
            writer
                .append(&mut state, EventKind::Paused { paused: true })
                .unwrap();
        }
        let index = Mutex::new(SearchIndex::open(&path).unwrap());
        index.lock().unwrap().sync_db_version().unwrap();
        let mut query = SearchRead::new(&index);
        let result = query
            .load_run("loading", |db, id| {
                let data = load_run_search_data(db, id)?;
                assert!(data.is_some());
                assert!(
                    index.try_lock().is_ok(),
                    "cold extraction must not hold the index"
                );
                let mut other = SearchRead::new(&index);
                assert!(other.run_data("other")?.is_some());
                writer.delete_run(id)?;
                other.read(SearchIndex::sync_db_version)??;
                Ok(data)
            })
            .unwrap();
        assert!(result.is_none());
        assert!(!index.lock().unwrap().runs.contains_key("loading"));
        let mut hit = SearchRead::new(&index);
        assert!(hit.run_data("other").unwrap().is_some());
        assert!(
            hit.database.is_none(),
            "cache hits should not checkout readers"
        );
    }
}
