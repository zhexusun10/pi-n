use super::configured_prewarm_config;
use crate::{model::Config, runtime::Runtime};

fn config(repository: &str, model: &str) -> Config {
    serde_json::from_value(serde_json::json!({
        "repository": repository, "model": model, "maxParallel": 1
    }))
    .unwrap()
}

#[test]
fn unconfigured_startup_does_not_discover_or_snapshot_the_installation() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = Runtime::open_lazy(temp.path()).unwrap();
    assert!(configured_prewarm_config(&runtime).is_none());
    assert!(!temp.path().join("shadow_repos").exists());
}

#[test]
fn saved_settings_choose_the_next_warm_project_without_rebinding_history() {
    let temp = tempfile::tempdir().unwrap();
    let mut runtime = Runtime::open_lazy(temp.path()).unwrap();
    runtime.state.mode.compile_mut().config = Some(config("historical-project", "history/model"));
    runtime.save_default_config(&config("selected-project", "selected/model")).unwrap();
    let warm = configured_prewarm_config(&runtime).unwrap();
    assert_eq!(warm.repository, "selected-project");
    assert_eq!(warm.model, "selected/model");
    assert_eq!(
        runtime.state.mode.compile_view().config.as_ref().unwrap().repository,
        "historical-project"
    );
}

#[test]
fn hiding_compile_skips_prewarm_even_with_history_and_model_only_saves() {
    let temp = tempfile::tempdir().unwrap();
    let mut runtime = Runtime::open_lazy(temp.path()).unwrap();
    runtime.state.mode.compile_mut().config = Some(config("history", "old/model"));
    let defaults = config("selected", "provider/model");
    let set_hidden = |runtime: &mut Runtime, hidden| {
        runtime.commit_settings(crate::store::SettingsUpdate {
            config: &defaults, run: None, hide_compile_mode: Some(hidden),
        }, None).unwrap();
    };
    set_hidden(&mut runtime, true);
    assert!(configured_prewarm_config(&runtime).is_none());
    runtime.save_default_config(&defaults).unwrap();
    assert!(runtime.store.settings().unwrap().unwrap().hide_compile_mode);
    assert!(configured_prewarm_config(&runtime).is_none());
    set_hidden(&mut runtime, false);
    assert_eq!(configured_prewarm_config(&runtime).unwrap().repository, "selected");
}

#[test]
fn missing_settings_use_event_model_but_invalid_settings_use_defaults() {
    let temp = tempfile::tempdir().unwrap();
    let mut runtime = Runtime::open_lazy(temp.path()).unwrap();
    runtime.state.mode.compile_mut().config = Some(config("selected-project", "legacy-model"));
    for saved in [None, Some("not JSON")] {
        if let Some(saved) = saved {
            runtime.store.seed_settings(saved);
        }
        assert!(configured_prewarm_config(&runtime).is_none());
        assert_eq!(runtime.state.mode.compile_view().config.as_ref().unwrap().model, "legacy-model");
        runtime.state.mode.compile_mut().config = Some(config("selected-project", "provider/model"));
        if saved.is_some() {
            assert!(configured_prewarm_config(&runtime).is_none());
        } else {
            let warm = configured_prewarm_config(&runtime).unwrap();
            assert_eq!(warm.repository, "selected-project");
            assert_eq!(warm.model, "provider/model");
        }
        runtime.state.mode.compile_mut().config = Some(config("selected-project", "legacy-model"));
    }
    runtime.state.mode.compile_mut().config = Some(config(" ", "provider/model"));
    assert!(configured_prewarm_config(&runtime).is_none());
}
