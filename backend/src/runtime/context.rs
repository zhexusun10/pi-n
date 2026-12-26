//! One application context per admitted data directory. Run projections share
//! the lease, settings writer and idle readers, never an active SQLite connection.
use super::{Config, RuntimeLock, Store};
use crate::keyed_gates::KeyedGates;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, RwLock},
};

pub(crate) struct AppContext {
    pub(super) root: PathBuf,
    pub(crate) settings: SettingsStore,
    pub(crate) readers: crate::store::ReaderPool,
    bindings: KeyedGates<String, RwLock<()>>,
    retention: Option<(u128, Arc<crate::cleanup::RetentionIndex>)>,
    _lease: Arc<RuntimeLock>,
}

impl AppContext {
    pub(super) fn new(root: &Path, lease: Arc<RuntimeLock>, primary: &Store) -> Self {
        Self {
            root: root.into(),
            readers: crate::store::ReaderPool::new(root.join("events.sqlite")),
            retention: database_id(root).map(|id| (id, primary.retention.clone())),
            settings: SettingsStore {
                root: root.into(),
                writer: Mutex::new(()),
                #[cfg(windows)]
                replacement: RwLock::new(()),
            },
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

/// Global UI preferences live alongside defaults, never in historical Run configs.
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SavedSettings {
    #[serde(flatten)]
    pub config: Config,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub hide_compile_mode: bool,
}

pub(crate) struct StartupSettings {
    pub config: Config,
    pub hide_compile_mode: bool,
    pub prewarm: bool,
}

pub(crate) struct SettingsStore {
    root: PathBuf,
    writer: Mutex<()>,
    // Windows can deny atomic replacement while a reader holds the old file
    // open. Exclude readers only across persist, not temp file writes or fsync.
    #[cfg(windows)]
    replacement: RwLock<()>,
}

impl SettingsStore {
    /// UI defaults and prewarming share the same source priority. A Run's
    /// environment and historical workspace policy never become global settings.
    pub(crate) fn startup(&self, fallback: impl FnOnce() -> Option<Config>) -> Option<StartupSettings> {
        let (mut config, hide_compile_mode) = match self.load_settings().ok().flatten() {
            Some(saved) => (saved.config, saved.hide_compile_mode),
            None => (fallback()?, false),
        };
        config.environment = None;
        config.clear_legacy_workspace_settings();
        config.max_feedback = crate::model::normalize_max_feedback(config.max_feedback);
        config.max_parallel = crate::model::normalize_max_parallel(config.max_parallel);
        // An invalid historical selection cannot start a worker. Other user
        // preferences, especially approval policy, remain independently usable.
        let selected = config.validate_model_selection().is_ok();
        if !selected {
            config.model.clear();
            config.role_models.clear();
            config.thinking_level = crate::model::default_thinking_level();
        }
        let prewarm = selected && !hide_compile_mode && !config.repository.trim().is_empty();
        Some(StartupSettings { config, hide_compile_mode, prewarm })
    }

    pub(crate) fn load(&self) -> Result<Option<Config>, String> {
        Ok(self.load_settings()?.map(|saved| saved.config))
    }

    pub(crate) fn load_settings(&self) -> Result<Option<SavedSettings>, String> {
        #[cfg(windows)]
        let reader = self.replacement.read().map_err(|e| e.to_string())?;
        let bytes = match fs::read(self.root.join("config.json")) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.to_string()),
        };
        #[cfg(windows)]
        drop(reader);
        let mut value: serde_json::Value =
            serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
        // Only global defaults inherit the new policy, never saved Run configs.
        if let Some(settings) = value.as_object_mut() {
            settings.entry("feedbackEnabled").or_insert(true.into());
        }
        let mut settings: SavedSettings =
            serde_json::from_value(value).map_err(|e| e.to_string())?;
        settings.config.clear_legacy_workspace_settings();
        Ok(Some(settings))
    }

    pub(crate) fn replace(&self, config: &Config, hide_compile_mode: Option<bool>) -> Result<(), String> {
        let _writer = self.writer.lock().map_err(|e| e.to_string())?;
        // Composer-only model changes omit UI preferences.
        let hidden = hide_compile_mode.unwrap_or_else(|| {
            self.load_settings().ok().flatten().is_some_and(|saved| saved.hide_compile_mode)
        });
        self.publish(config.clone(), hidden)
    }

    /// A conversation owns its model choices, not the defaults for new Runs.
    /// Do not replace unreadable settings with a stale model from history.
    pub(crate) fn save_conversation(
        &self,
        config: &Config,
        fallback: Option<&Config>,
        hide_compile_mode: Option<bool>,
    ) -> Result<(), String> {
        let _writer = self.writer.lock().map_err(|e| e.to_string())?;
        let saved = self
            .load_settings()
            .map_err(|e| format!("Cannot read settings: {e}"))?;
        let mut defaults = config.clone();
        if let Some(global) = saved.as_ref().map(|s| &s.config).or(fallback) {
            defaults.model.clone_from(&global.model);
            defaults.thinking_level.clone_from(&global.thinking_level);
            defaults.role_models.clone_from(&global.role_models);
        }
        self.publish(defaults, hide_compile_mode.unwrap_or_else(|| saved.is_some_and(|s| s.hide_compile_mode)))
    }

    fn publish(&self, mut config: Config, hide_compile_mode: bool) -> Result<(), String> {
        config.environment = None;
        config.clear_legacy_workspace_settings();
        let bytes = serde_json::to_vec_pretty(&SavedSettings { config, hide_compile_mode })
            .map_err(|e| e.to_string())?;
        let write = || -> std::io::Result<()> {
            let mut file = tempfile::NamedTempFile::new_in(&self.root)?;
            file.write_all(&bytes)?;
            file.as_file().sync_all()?;
            #[cfg(windows)]
            let _replace = self.replacement.write().unwrap_or_else(|e| e.into_inner());
            file.persist(self.root.join("config.json"))
                .map_err(|e| e.error)?;
            Ok(())
        };
        write().map_err(|error| format!("Cannot save settings: {error}"))?;
        // Apply in writer order, before another Run can publish a newer choice.
        #[cfg(not(feature = "fixture"))]
        crate::engine::set_compile_prewarm_enabled(!hide_compile_mode);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::Runtime;

    #[test]
    fn shared_settings_writer_preserves_global_model_across_runs() {
        let root = tempfile::tempdir().unwrap();
        let primary = Runtime::open_lazy(root.path()).unwrap();
        let child = primary.open_run("").unwrap();
        let config = |model: &str| -> Config {
            serde_json::from_value(serde_json::json!({"repository":"project","model":model}))
                .unwrap()
        };
        let original = config("test/old");
        primary.save_default_config(&original).unwrap();
        let lock = primary.app.settings.writer.lock().unwrap();
        assert!(child.app.settings.writer.try_lock().is_err());
        let mut conversation = config("test/local");
        conversation.max_parallel = 7;
        std::thread::scope(|scope| {
            scope.spawn(move || {
                child
                    .app
                    .settings
                    .save_conversation(&conversation, Some(&original), None)
                    .unwrap()
            });
            primary.app.settings.publish(config("test/new"), false).unwrap();
            drop(lock);
        });
        let saved = primary.app.settings.load().unwrap().unwrap();
        assert_eq!(saved.model, "test/new");
        assert_eq!(saved.max_parallel, 7);
        fs::write(root.path().join("config.json"), "broken").unwrap();
        assert!(primary
            .app
            .settings
            .save_conversation(&saved, None, None)
            .is_err());
        assert_eq!(
            fs::read(root.path().join("config.json")).unwrap(),
            b"broken"
        );
    }
}
