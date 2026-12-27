//! One application context per admitted data directory. Run projections share
//! the lease, settings writer and idle readers, never an active SQLite connection.
use super::{Config, RuntimeLock, Store};
use crate::keyed_gates::KeyedGates;
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex, RwLock},
};

pub(crate) struct AppContext {
    pub(super) root: PathBuf,
    pub(crate) previous_data_dir: Option<PathBuf>,
    // Keep post-commit prewarm changes in the order of the SQLite writes.
    pub(super) settings_writer: Mutex<()>,
    pub(crate) readers: crate::store::ReaderPool,
    bindings: KeyedGates<String, RwLock<()>>,
    retention: Option<(u128, Arc<crate::cleanup::RetentionIndex>)>,
    _lease: Arc<RuntimeLock>,
}

impl AppContext {
    pub(super) fn new(
        root: &Path, lease: Arc<RuntimeLock>, primary: &Store, previous_data_dir: Option<PathBuf>,
    ) -> Self {
        Self {
            root: root.into(),
            previous_data_dir,
            readers: crate::store::ReaderPool::new(root.join("events.sqlite")),
            retention: database_id(root).map(|id| (id, primary.retention.clone())),
            settings_writer: Mutex::new(()),
            bindings: Default::default(),
            _lease: lease,
        }
    }

    /// A Run ID reservation cannot protect an ID which does not exist yet.
    /// Bindings share a gate; only removing that project needs it exclusively.
    /// Never wait for the gate with a Run mutex held.
    pub(crate) fn binding_gate(&self, repository: &str) -> Result<Arc<RwLock<()>>, String> {
        let key = crate::path_identity::path_key(Path::new(repository));
        self.bindings.get(key)
    }

    pub(crate) fn writer(&self) -> Result<Store, String> {
        Store::open_writer(&self.root.join("events.sqlite")).map(|store| self.share_retention(store))
    }

    pub(crate) fn retention_reader(&self) -> Result<Store, String> {
        Store::open_reader(&self.root.join("events.sqlite")).map(|store| self.share_retention(store))
    }

    // Replaced databases can have identical heads. Unknown file identities
    // keep their own connection-local cache, never another file's evidence.
    fn share_retention(&self, mut store: Store) -> Store {
        if let Some((id, index)) = &self.retention {
            if database_id(&self.root) == Some(*id) {
                store.retention = index.clone();
            }
        }
        store
    }
}

fn database_id(root: &Path) -> Option<u128> {
    crate::store::db_file_id(&root.join("events.sqlite"))
}

/// UI defaults and prewarming share the same source priority. A Run's
/// environment never becomes a global setting.
pub(crate) fn startup_settings(
    saved: Option<crate::store::SavedSettings>,
    fallback: impl FnOnce() -> Option<Config>,
) -> Option<crate::store::SavedSettings> {
    let mut settings = match saved {
        Some(saved) => saved,
        None => crate::store::SavedSettings { config: fallback()?, hide_compile_mode: false },
    };
    let config = &mut settings.config;
    config.environment = None;
    config.max_feedback = crate::model::normalize_max_feedback(config.max_feedback);
    config.max_parallel = crate::model::normalize_max_parallel(config.max_parallel);
    config.reset_invalid_model_settings();
    Some(settings)
}

#[cfg(test)]
mod tests {
    use crate::{model::Config, runtime::Runtime, store::SettingsUpdate};

    #[test]
    fn shared_settings_writer_preserves_global_model_across_runs() {
        let root = tempfile::tempdir().unwrap();
        let primary = Runtime::open_lazy(root.path()).unwrap();
        let mut child = primary.open_run("").unwrap();
        let global = Config {
            model: "test/global".into(),
            ..Default::default()
        };
        let local = Config {
            model: "test/local".into(),
            max_parallel: 7,
            ..Default::default()
        };
        child.state.run_id = uuid::Uuid::new_v4().to_string();
        let run = child.state.run_id.clone();
        let gate = primary.app.settings_writer.lock().unwrap();
        assert!(child.app.settings_writer.try_lock().is_err());
        std::thread::scope(|scope| {
            scope.spawn(move || {
                child
                    .commit_settings(
                        SettingsUpdate {
                            config: &local,
                            hide_compile_mode: None,
                            run: Some(&run),
                        },
                        None,
                    )
                    .unwrap();
            });
            primary
                .store
                .save_settings(
                    SettingsUpdate {
                        config: &global,
                        hide_compile_mode: Some(true),
                        run: None,
                    },
                    None,
                    None,
                )
                .unwrap();
            drop(gate);
        });
        let saved = primary.store.settings().unwrap().unwrap();
        assert_eq!(saved.config.model, "test/global");
        assert_eq!(saved.config.max_parallel, 7);
        assert!(saved.hide_compile_mode);
    }
}
