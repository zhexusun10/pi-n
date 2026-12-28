//! Global preferences belong to this Run database. The singleton is absent
//! until the first save. Invalid fields use current defaults independently.
use super::{Connection, OptionalExtension, Store};
use crate::model::Config;

/// Global UI preferences live alongside defaults, never in historical Run configs.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SavedSettings {
    #[serde(flatten)]
    pub config: Config,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub hide_compile_mode: bool,
}

impl SavedSettings {
    /// Decode preferences independently. A bad field must neither resurrect a
    /// Run's opt-ins nor discard unrelated choices such as manual approval.
    fn decode(bytes: &[u8]) -> Self {
        let value: serde_json::Value = serde_json::from_slice(bytes).unwrap_or_default();
        let mut config = Config::default();
        macro_rules! preference {
            ($key:literal, $field:ident) => {
                if let Ok(parsed) = serde_json::from_value(value[$key].clone()) {
                    config.$field = parsed;
                }
            };
        }
        preference!("repository", repository);
        preference!("model", model);
        preference!("thinkingLevel", thinking_level);
        preference!("maxParallel", max_parallel);
        preference!("maxFeedback", max_feedback);
        preference!("autoApprove", auto_approve);
        preference!("postTaskReview", post_task_review);
        preference!("feedbackEnabled", feedback_enabled);
        preference!("isolatedWorkspacesEnabled", isolated_workspaces_enabled);
        #[cfg(feature = "fixture")]
        {
            preference!("engine", engine);
            preference!("piCommand", pi_command);
            preference!("piArgs", pi_args);
        }
        let has_shared_level = value["thinkingLevel"].as_str()
            .is_some_and(|level| Config::THINKING_LEVELS.contains(&level));
        for (role, profile) in &mut config.role_models {
            let saved = &value["roleModels"][role.as_str()];
            profile.model = saved["model"].as_str().unwrap_or_default().to_owned();
            // Missing overrides inherit a valid shared level. Invalid preferences
            // keep the factory default for that role, not another role's level.
            match saved.get("thinkingLevel") {
                None if has_shared_level => profile.thinking_level = None,
                Some(level) => {
                    if let Some(level) = level.as_str().filter(|s| Config::THINKING_LEVELS.contains(s)) {
                        profile.thinking_level = Some(level.into());
                    }
                }
                _ => {}
            }
        }
        config.reset_invalid_model_settings();
        Self {
            config,
            hide_compile_mode: value["hideCompileMode"].as_bool().unwrap_or_default(),
        }
    }
}

pub(crate) struct SettingsUpdate<'a> {
    pub config: &'a Config,
    pub hide_compile_mode: Option<bool>,
    pub run: Option<&'a str>,
}

fn read(db: &Connection) -> Result<Option<SavedSettings>, String> {
    db.query_row("SELECT payload FROM settings WHERE id=1", [], |row| {
        let bytes = match row.get_ref(0)? {
            rusqlite::types::ValueRef::Text(raw) => raw,
            _ => &[],
        };
        Ok(SavedSettings::decode(bytes))
    })
    .optional()
    .map_err(|e| format!("Cannot read settings: {e}"))
}

impl Store {
    pub(crate) fn settings(&self) -> Result<Option<SavedSettings>, String> {
        read(&self.connection)
    }

    #[cfg(test)]
    pub(crate) fn settings_payload(&self) -> Option<String> {
        self.connection
            .query_row("SELECT payload FROM settings WHERE id=1", [], |row| {
                row.get(0)
            })
            .optional()
            .unwrap()
    }

    #[cfg(test)]
    pub(crate) fn seed_settings(&self, payload: &str) {
        self.connection
            .execute(
                "INSERT OR REPLACE INTO settings(id,payload) VALUES(1,?1)",
                [payload],
            )
            .unwrap();
    }
}

impl SettingsUpdate<'_> {
    pub(super) fn write(
        &self,
        tx: &rusqlite::Transaction<'_>,
        fallback: Option<&Config>,
    ) -> Result<(), String> {
        // Merge under the same transaction that records any Run model change.
        // A conversation edits its own model without replacing the global one.
        let saved = read(tx)?;
        let mut config = self.config.clone();
        config.environment = None;
        if self.run.is_some() {
            if let Some(global) = saved.as_ref().map(|s| &s.config).or(fallback) {
                config.model.clone_from(&global.model);
                config.thinking_level.clone_from(&global.thinking_level);
                config.role_models.clone_from(&global.role_models);
            }
        }
        let hide_compile_mode = self
            .hide_compile_mode
            .unwrap_or_else(|| saved.is_some_and(|s| s.hide_compile_mode));
        let payload = serde_json::to_string(&SavedSettings {
            config,
            hide_compile_mode,
        })
        .map_err(|e| e.to_string())?;
        let written = tx
            .execute(
                "INSERT INTO settings(id,payload) VALUES(1,?1)
             ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
                [payload],
            )
            .map_err(|e| format!("Cannot save settings: {e}"))?;
        if written != 1 {
            return Err("Settings write did not replace the singleton".into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::Runtime;

    #[test]
    fn saved_shared_thinking_stays_inherited_without_role_overrides() {
        let config = SavedSettings::decode(br#"{"thinkingLevel":"low"}"#).config;
        assert_eq!(config.thinking_level, "low");
        assert!(config.role_models.is_empty());
        assert_eq!(config.node_agent_settings().thinking_level.as_deref(), Some("low"));

        let config = SavedSettings::decode(br#"{"thinkingLevel":"medium","roleModels":{"nodeAgent":{"thinkingLevel":false}}}"#).config;
        assert_eq!(config.node_agent_settings().thinking_level.as_deref(), Some("high"));
        assert!(!config.role_models.contains_key("planner"));
    }

    #[test]
    fn invalid_preferences_default_independently_without_rewriting_the_row() {
        let root = tempfile::tempdir().unwrap();
        let runtime = Runtime::open_lazy(root.path()).unwrap();
        let raw = r#"{"repository":"repo","model":"invalid","autoApprove":false,
            "feedbackEnabled":"true","isolatedWorkspacesEnabled":42,"hideCompileMode":"no",
            "thinkingLevel":"obsolete","roleModels":{"planner":{"model":"valid/planner","thinkingLevel":"bad"},
            "nodeAgent":{"model":42,"thinkingLevel":"high"}},"maxParallel":"old","maxFeedback":6}"#;
        let store = &runtime.store;
        store.seed_settings(raw);
        let saved = store.settings().unwrap().unwrap();
        let config = saved.config;
        assert_eq!(config.repository, "repo");
        assert!(!saved.hide_compile_mode && !config.auto_approve);
        assert!(!config.feedback_enabled && !config.isolated_workspaces_enabled);
        assert!(config.model.is_empty());
        assert_eq!(config.thinking_level, Config::default().thinking_level);
        assert_eq!(config.max_parallel, Config::default().max_parallel);
        assert_eq!(config.max_feedback, 6);
        assert_eq!(config.role_models.len(), 2);
        assert_eq!(
            config.role_models["nodeAgent"].thinking_level.as_deref(),
            Some("high")
        );
        assert!(config.role_models["nodeAgent"].model.is_empty());
        assert_eq!(config.role_models["planner"].model, "valid/planner");
        assert_eq!(config.role_models["planner"].thinking_level.as_deref(), Some("max"));
        assert_eq!(store.settings_payload().as_deref(), Some(raw));
        for invalid in ["broken", "null", "[]", "true"] {
            store.seed_settings(invalid);
            let saved = store.settings().unwrap().unwrap();
            assert!(!saved.hide_compile_mode);
            assert_eq!(
                serde_json::to_value(saved.config).unwrap(),
                serde_json::to_value(Config::default()).unwrap()
            );
            assert_eq!(store.settings_payload().as_deref(), Some(invalid));
        }
    }

    #[test]
    fn settings_survive_history_clear_and_remain_local_to_the_database() {
        let root = tempfile::tempdir().unwrap();
        let a = root.path().join("a");
        let b = root.path().join("b");
        let runtime = Runtime::open_lazy(&a).unwrap();
        runtime
            .save_default_config(&Config {
                model: "test/a".into(),
                ..Default::default()
            })
            .unwrap();
        runtime.store.clear().unwrap();
        drop(runtime);
        let reopened = Runtime::open_lazy(&a).unwrap();
        assert_eq!(
            reopened.store.settings().unwrap().unwrap().config.model,
            "test/a"
        );
        assert!(Runtime::open_lazy(&b)
            .unwrap()
            .store
            .settings()
            .unwrap()
            .is_none());
        assert!(!a.join("config.json").exists());
    }

    #[test]
    fn missing_settings_table_is_rejected_without_reinitializing_the_store() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("events.sqlite");
        let store = Store::open(&path).unwrap();
        store
            .connection
            .execute_batch("DROP TABLE settings")
            .unwrap();
        drop(store);
        let before = std::fs::read(&path).unwrap();
        for open in [Store::open, Store::open_writer, Store::open_reader] {
            let error = open(&path)
                .err()
                .expect("incomplete store must fail admission");
            assert!(error.contains("settings"), "{error}");
        }
        assert_eq!(std::fs::read(path).unwrap(), before);
    }
}
