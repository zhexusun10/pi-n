//! Disposable sidebar projection: no Store::load, transcript hydration, Git
//! inspection, schema changes or runtime lock. Only business metadata is reduced;
//! the canonical reducer remains the authority for phase and active work.
use crate::model::RunPhase;
use crate::model::{project_event, Event, Snapshot};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::Serialize;
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
};

#[derive(Clone, Debug, Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSummary {
    pub run_id: String,
    pub repository: String,
    pub title: String,
    #[ts(type = "number")]
    pub updated_at: u64,
    #[ts(type = "number")]
    pub last_sequence: i64,
    pub plan_type: Option<String>,
    pub phase: RunPhase,
    pub has_active_executions: bool,
    pub planner_running: bool,
}

impl ConversationSummary {
    pub(crate) fn has_live_writers(&self) -> bool {
        self.planner_running || self.phase == RunPhase::Planning || self.has_active_executions
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConversationPreview {
    updated_at: u64,
    first_prompt: String,
}

impl super::Store {
    /// One indexed seek per requested Run, in a single WAL snapshot. Do not
    /// replay events or open a writer just to reconcile a missed SSE interval.
    pub(crate) fn conversation_revisions(&self, ids: &[String]) -> Result<Vec<Option<i64>>, String> {
        let mut query = self.connection.prepare_cached(
            "SELECT (SELECT sequence FROM events WHERE run_id = candidate.value
                     AND NOT EXISTS (SELECT 1 FROM deleted_runs WHERE run_id = candidate.value)
                     ORDER BY sequence DESC LIMIT 1)
             FROM json_each(?1) AS candidate ORDER BY candidate.key",
        ).map_err(|e| e.to_string())?;
        let rows = query
            .query_map([serde_json::to_string(ids).map_err(|e| e.to_string())?], |row| row.get(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<_, _>>().map_err(|e| e.to_string())
    }

    pub(crate) fn conversation_preview(
        &self,
        run_id: &str,
    ) -> Result<Option<ConversationPreview>, String> {
        self.connection
            .query_row(
                "SELECT timestamp, (
                    SELECT CASE kind
                        WHEN 'planning_started' THEN json_extract(payload, '$.goal')
                        WHEN 'created' THEN COALESCE(json_extract(payload, '$.goal'), json_extract(payload, '$.graph.originalGoal'))
                    END
                    FROM events
                    WHERE run_id = ?1 AND kind IN ('planning_started', 'created')
                    ORDER BY sequence LIMIT 1
                 )
                 FROM events
                 WHERE run_id = ?1 AND NOT EXISTS (SELECT 1 FROM deleted_runs WHERE run_id = ?1)
                 ORDER BY sequence DESC LIMIT 1",
                [run_id],
                |row| {
                    let prompt: Option<String> = row.get(1)?;
                    Ok(ConversationPreview {
                        updated_at: row.get(0)?,
                        first_prompt: truncate_summary_title(prompt.as_deref().unwrap_or("").trim()),
                    })
                },
            )
            .optional()
            .map_err(|error| error.to_string())
    }
}

#[derive(Clone, Default)]
pub struct ConversationCatalog {
    pub conversations: Vec<ConversationSummary>,
    /// Preserve browser hints for these IDs, but never invent their status.
    pub unavailable_run_ids: Vec<String>,
}

#[derive(Clone)]
enum CachedRunOutcome {
    Summary(Option<ConversationSummary>),
    Unavailable,
}

#[derive(Clone)]
struct CachedRunEntry {
    max_sequence: i64,
    event_count: i64,
    outcome: CachedRunOutcome,
    state: Option<Snapshot>,
    // Reduced replay payload size is an eviction weight, not a heap measurement.
    replay_bytes: usize,
}

const RECENT_STATES: usize = 16;
const MAX_STATES: usize = 32;
const MAX_REPLAY_BYTES: usize = 16 * 1024 * 1024;

#[derive(Default)]
struct ProjectionBudget { count: usize, bytes: usize }

impl ProjectionBudget {
    fn admit(&mut self, rank: usize, entry: &CachedRunEntry) -> bool {
        let live = matches!(&entry.outcome, CachedRunOutcome::Summary(Some(s)) if s.has_live_writers());
        if entry.state.is_none() || (!live && rank >= RECENT_STATES)
            || self.count >= MAX_STATES || entry.replay_bytes > MAX_REPLAY_BYTES - self.bytes {
            return false;
        }
        self.count += 1;
        self.bytes += entry.replay_bytes;
        true
    }
}

struct Catalog {
    connection: Connection,
    version: Option<i64>,
    table_fingerprint: Option<super::heads::HeadStamp>,
    runs: HashMap<String, CachedRunEntry>,
    projection: ConversationCatalog,
}

type CatalogSlot = (Option<u128>, Arc<Mutex<Catalog>>);
static CATALOGS: OnceLock<Mutex<HashMap<PathBuf, CatalogSlot>>> = OnceLock::new();

pub fn conversation_summaries(path: &Path) -> Result<ConversationCatalog, String> {
    let current_id = super::db_file_id(path);
    let catalog = {
        let mut catalogs = CATALOGS
            .get_or_init(Default::default)
            .lock()
            .map_err(|e| e.to_string())?;
        if let Some((saved_id, catalog)) = catalogs.get(path) {
            if current_id.is_some() && *saved_id == current_id {
                catalog.clone()
            } else {
                // Drop the stale connection first so its WAL/SHM handles close
                // before opening the replacement database at the same path.
                drop(catalogs.remove(path));
                open_catalog_entry(path, current_id, &mut catalogs)?
            }
        } else {
            open_catalog_entry(path, current_id, &mut catalogs)?
        }
    };
    let mut catalog = catalog.lock().map_err(|e| e.to_string())?;
    let version: i64 = catalog
        .connection
        .query_row("PRAGMA data_version", [], |row| row.get(0))
        .map_err(|e| e.to_string())?;
    if catalog.version == Some(version) {
        return Ok(catalog.projection.clone());
    }
    super::validate_database(&catalog.connection)?;
    refresh_summaries(&mut catalog, version)?;
    Ok(catalog.projection.clone())
}

fn open_catalog_entry(
    path: &Path,
    file_id: Option<u128>,
    catalogs: &mut HashMap<PathBuf, CatalogSlot>,
) -> Result<Arc<Mutex<Catalog>>, String> {
    // Never call Store::open here: this worker must not initialize or
    // migrate a database, take the store write lock, or touch runtime state.
    let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    connection
        .busy_timeout(std::time::Duration::from_secs(2))
        .map_err(|e| e.to_string())?;
    super::validate_database(&connection)?;
    let catalog = Arc::new(Mutex::new(Catalog {
        connection,
        version: None,
        table_fingerprint: None,
        runs: HashMap::new(),
        projection: ConversationCatalog::default(),
    }));
    catalogs.insert(path.to_owned(), (file_id, catalog.clone()));
    Ok(catalog)
}

fn refresh_summaries(catalog: &mut Catalog, version: i64) -> Result<(), String> {
    let transaction = catalog.connection.transaction().map_err(|e| e.to_string())?;
    // `PRAGMA data_version` also advances on every `execution_logs` append while
    // agents stream stdout. Short-circuit when `events` and `deleted_runs` are unchanged.
    let fingerprint = super::heads::head_stamp(&transaction)?;
    if catalog.table_fingerprint == Some(fingerprint) {
        transaction.commit().map_err(|e| e.to_string())?;
        catalog.version = Some(version);
        return Ok(());
    }

    let ordered_runs: Vec<(String, i64, i64)> = {
        let mut stmt = transaction
            .prepare_cached(
                "SELECT run_id, last_sequence, event_count
                 FROM run_heads
                 WHERE run_id NOT IN (SELECT run_id FROM deleted_runs)
                 ORDER BY first_sequence DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    };

    let repaired = catalog.table_fingerprint.is_some_and(|old| old.repairs != fingerprint.repairs);
    let active_ids: HashSet<&str> = ordered_runs.iter().map(|(id, _, _)| id.as_str()).collect();
    let mut updated_entries: Vec<(String, CachedRunEntry)> = Vec::new();
    let mut budget = ProjectionBudget::default();
    let mut retire = Vec::new();
    for (rank, (id, max_sequence, event_count)) in ordered_runs.iter().enumerate() {
        let cached = catalog.runs.get(id).filter(|_| !repaired);
        if let Some(hit) = cached.filter(|entry| {
            entry.max_sequence == *max_sequence && entry.event_count == *event_count
        }) {
            // A hit may have aged out since the previous refresh. Do not
            // actually evict anything until the read transaction succeeds.
            if hit.state.is_some() && !budget.admit(rank, hit) {
                retire.push(id);
            }
            continue;
        }
        let incremental_base = cached.and_then(|entry| {
            (*max_sequence > entry.max_sequence && *event_count > entry.event_count)
                .then(|| entry.state.as_ref().map(|s| (entry.max_sequence, s.clone())))
                .flatten()
        });
        let (after, state, mut replay_bytes) = match incremental_base {
            Some((after, state)) => (after, state, cached.map_or(0, |entry| entry.replay_bytes)),
            None => (0, Snapshot { run_id: id.clone(), ..Default::default() }, 0),
        };
        let (outcome, state) = read_single_run_summary_from(
            &transaction, id, after, state, &mut replay_bytes,
        )?;
        let mut entry = CachedRunEntry {
            max_sequence: *max_sequence, event_count: *event_count, outcome, state, replay_bytes,
        };
        if !budget.admit(rank, &entry) {
            entry.state = None;
        }
        updated_entries.push((id.clone(), entry));
    }

    transaction.commit().map_err(|e| e.to_string())?;

    // Commit cache mutations only after the read transaction succeeds so errors
    // never promote a partial or stale cached view.
    catalog.runs.retain(|id, _| active_ids.contains(id.as_str()));
    for id in retire {
        if let Some(entry) = catalog.runs.get_mut(id) {
            entry.state = None;
        }
    }
    for (id, entry) in updated_entries {
        catalog.runs.insert(id, entry);
    }

    let mut projection = ConversationCatalog::default();
    for (id, _, _) in ordered_runs {
        if let Some(entry) = catalog.runs.get(&id) {
            match &entry.outcome {
                CachedRunOutcome::Unavailable => projection.unavailable_run_ids.push(id),
                CachedRunOutcome::Summary(Some(summary)) => {
                    projection.conversations.push(summary.clone())
                }
                CachedRunOutcome::Summary(None) => {}
            }
        }
    }
    catalog.projection = projection;
    catalog.table_fingerprint = Some(fingerprint);
    catalog.version = Some(version);
    Ok(())
}

fn read_single_run_summary_from(
    transaction: &rusqlite::Transaction<'_>,
    id: &str,
    after_sequence: i64,
    mut state: Snapshot,
    replay_bytes: &mut usize,
) -> Result<(CachedRunOutcome, Option<Snapshot>), String> {
    // Keep at most one Run's business projection; omit heavy current fields.
    let mut statement = transaction
        .prepare_cached(super::REDUCED_EVENTS_SQL)
        .map_err(|e| e.to_string())?;
    let mut rows = statement
        .query(params![id, after_sequence])
        .map_err(|e| e.to_string())?;
    let mut latest = None;
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let sequence = row.get(0).map_err(|e| e.to_string())?;
        let timestamp = row.get(1).map_err(|e| e.to_string())?;
        latest = Some((timestamp, sequence));
        let payload = row.get_ref(4).map_err(|e| e.to_string())?
            .as_str_or_null().map_err(|e| e.to_string())?;
        *replay_bytes = replay_bytes.saturating_add(payload.map_or(0, str::len));
        let kind = payload.and_then(|payload| super::reduced_event(payload).ok());
        let succeeded = kind.is_some_and(|kind| {
            // Invalid references in a damaged Run must not poison the cache
            // mutex or prevent unrelated Runs/settings from loading.
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                project_event(
                    &mut state,
                    &Event {
                        sequence,
                        timestamp,
                        kind,
                    },
                );
            }))
            .is_ok()
        });
        if !succeeded {
            eprintln!("[Pi^n] Sidebar metadata unavailable for Run {id}");
            return Ok((CachedRunOutcome::Unavailable, None));
        }
    }
    let summary = latest.and_then(|(time, sequence)| build_summary(&state, time, sequence));
    Ok((CachedRunOutcome::Summary(summary), Some(state)))
}

/// Upper bound on sidebar fallback titles derived from `original_goal`.
/// Keeping sidebar titles bounded prevents multi-megabyte pasted prompts from
/// inflating `bootstrap` payloads, `localStorage`, or WebKit line-clamp layout.
const MAX_SUMMARY_TITLE_CHARS: usize = 512;

pub(crate) fn truncate_summary_title(raw: &str) -> String {
    if raw.len() <= MAX_SUMMARY_TITLE_CHARS {
        return raw.to_owned();
    }
    match raw.char_indices().nth(MAX_SUMMARY_TITLE_CHARS) {
        Some((byte_idx, _)) => format!("{}…", raw[..byte_idx].trim_end()),
        None => raw.to_owned(),
    }
}

fn build_summary(state: &Snapshot, updated_at: u64, last_sequence: i64) -> Option<ConversationSummary> {
    let config = state.config.as_ref()?;
    if state.run_id.is_empty() || config.repository.is_empty() {
        return None;
    }
    let facts = state.activity_facts();
    let raw_title = state
        .title
        .as_deref()
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .unwrap_or(&state.original_goal);
    let title = truncate_summary_title(raw_title);
    Some(ConversationSummary {
        run_id: state.run_id.clone(),
        repository: config.repository.clone(),
        title,
        updated_at,
        last_sequence,
        plan_type: state.plan_type.clone(),
        phase: state.phase,
        has_active_executions: facts.has_active_executions(),
        planner_running: facts.planner_running,
    })
}

#[cfg(test)]
pub(crate) fn forget_catalog(path: &Path) {
    if let Some(catalogs) = CATALOGS.get() {
        catalogs.lock().unwrap().remove(path);
    }
}

#[cfg(test)]
#[path = "conversations_tests.rs"]
mod tests;
