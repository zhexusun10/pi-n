//! Planner model and provider admission checks.
use super::*;

pub fn validate_planning_preflight(config: &Config) -> Result<(), String> {
    crate::workspace::validate_compile_workspace(std::path::Path::new(&config.repository))?;
    #[cfg(not(feature = "fixture"))]
    {
        crate::native::warm_graph_runtime(PathBuf::from(&config.repository));
        crate::native::require_graph_execution()?;
    }
    validate_planning_models_preflight(config, opening::provider_catalog)
}

pub(super) fn validate_planning_models_preflight(
    config: &Config,
    fetch_catalog: impl Fn() -> Option<serde_json::Value>,
) -> Result<(), String> {
    crate::runtime::validate_run_settings(config)?;
    let roles: &[PiRole] = if config.role_models.contains_key("nodeAgent") {
        &[PiRole::Planner, PiRole::NodeAgent]
    } else {
        &[PiRole::Planner]
    };
    opening::validate_models(config, roles, fetch_catalog)
}

#[cfg(all(test, not(feature = "fixture")))]
pub(super) use opening::validate_role_model_preflight;

#[test]
fn desktop_allows_direct_but_not_compile() {
    use crate::workspace::{detect, inspect_directory, materialize_shadow_repo, validate_binding, validate_compile_workspace};
    use std::{fs, path::{Path,PathBuf}};
    // Isolate HOME from parallel tests and never touch the user's desktop.
    const MARKER: &str = "PI_N_TEST_DESKTOP_HOME";
    let Some(home) = std::env::var_os(MARKER) else {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().canonicalize().unwrap();
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "server::planning_preflight::desktop_allows_direct_but_not_compile"])
            .env(MARKER, &home)
            .env("HOME", &home)
            .env("USERPROFILE", &home)
            .status()
            .unwrap();
        assert!(status.success());
        assert!(home.join("Desktop/project").is_dir(), "the isolated test never ran");
        return;
    };
    let desktop = PathBuf::from(home).join("Desktop");
    let project = desktop.join("project");
    fs::create_dir_all(&project).unwrap();
    let info = inspect_directory(Some(&desktop)).unwrap().unwrap();
    assert!(info.direct_only);
    let binding = Path::new(&info.path);
    validate_binding(binding).unwrap();
    assert!(detect(Some(binding)).unwrap().is_some());
    let config = serde_json::from_value(serde_json::json!({
        "repository": info.path, "model": "test/model"
    })).unwrap();
    #[cfg(feature = "fixture")]
    direct::validate_models(&ExecutionConfig::from(&config), opening::provider_catalog).unwrap();
    let error = validate_planning_preflight(&config).unwrap_err();
    assert!(error.contains("Direct") && error.contains("Compile"));
    assert_eq!(materialize_shadow_repo(binding, &[]).unwrap_err(), error);
    assert!(!inspect_directory(Some(&project)).unwrap().unwrap().direct_only);
    validate_compile_workspace(&project).unwrap();
    #[cfg(unix)]
    {
        let alias = desktop.with_file_name("alias");
        std::os::unix::fs::symlink(&desktop, &alias).unwrap();
        assert_eq!(validate_compile_workspace(&alias).unwrap_err(), error);
    }
}
