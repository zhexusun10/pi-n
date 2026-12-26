//! Planner model and provider admission checks.
use super::*;

pub(super) fn resolve_plan_mode(mode: Option<&str>) -> Result<&'static str, String> {
    match mode {
        None | Some("serial") => Ok("serial"),
        Some("graph") => Ok("graph"),
        Some(other) => Err(format!(
            "Unsupported planning mode '{other}': expected 'serial' or 'graph'"
        )),
    }
}

pub fn validate_planning_preflight(config: &Config, mode: Option<&str>) -> Result<(), String> {
    let resolved_mode = resolve_plan_mode(mode)?;
    if resolved_mode == "graph" {
        crate::workspace::validate_compile_workspace(std::path::Path::new(&config.repository))?;
        #[cfg(not(feature = "fixture"))]
        {
            crate::native::warm_graph_runtime(PathBuf::from(&config.repository));
            crate::native::require_graph_execution()?;
        }
    }
    validate_planning_models_preflight(config, Some(resolved_mode), || {
        #[cfg(not(feature = "fixture"))]
        {
            crate::provider_auth::request(serde_json::json!({
                "version": 1,
                "operation": "catalog",
                "refresh": false
            }))
            .ok()
        }
        #[cfg(feature = "fixture")]
        {
            None
        }
    })
}

pub(super) fn validate_planning_models_preflight(
    config: &Config,
    mode: Option<&str>,
    fetch_catalog: impl Fn() -> Option<serde_json::Value>,
) -> Result<(), String> {
    let resolved_mode = resolve_plan_mode(mode)?;
    crate::runtime::validate_run_settings(config)?;
    if config.environment.is_some() && resolved_mode != "graph" {
        return Err(
            "Managed environments require explicit Graph routing; Serial is not silently changed"
                .into(),
        );
    }
    let need_planner = resolved_mode == "graph";
    // Keep validation order and failure behavior, but reuse one catalog response
    // when both roles need checking. Check each model's format before its lookup.
    let catalog = std::cell::OnceCell::new();

    if need_planner {
        let planner_cfg = PiModelConfig::resolve(PiRole::Planner, config);
        validate_role_model_preflight(
            PiRole::Planner,
            &planner_cfg.model,
            &catalog,
            &fetch_catalog,
        )?;
    }
    // Check NodeAgent for Serial runs and whenever explicit NodeAgent settings
    // are configured, before approving Serial or handing a Graph to the user.
    if resolved_mode == "serial" || config.role_models.contains_key("nodeAgent") {
        let node_cfg = PiModelConfig::resolve(PiRole::NodeAgent, config);
        validate_role_model_preflight(
            PiRole::NodeAgent,
            &node_cfg.model,
            &catalog,
            &fetch_catalog,
        )?;
    }
    Ok(())
}

#[cfg(not(feature = "fixture"))]
fn provider_for_model<'a>(providers: &'a [serde_json::Value], model: &str) -> Option<&'a str> {
    // Provider ids may contain "/" themselves, so match known ids longest
    // first instead of taking the first path segment. This mirrors Pi's own
    // --model resolution and keeps a URL-derived provider authenticated once.
    providers
        .iter()
        .filter_map(|provider| provider.get("id").and_then(|id| id.as_str()))
        .filter(|id| {
            model
                .strip_prefix(id)
                .is_some_and(|rest| rest.starts_with('/') && rest.len() > 1)
        })
        .max_by_key(|id| id.len())
}

pub(super) fn validate_role_model_preflight(
    role: PiRole,
    model: &str,
    _catalog: &std::cell::OnceCell<Option<serde_json::Value>>,
    _fetch_catalog: &impl Fn() -> Option<serde_json::Value>,
) -> Result<(), String> {
    let trimmed = model.trim();
    if trimmed.is_empty() {
        return Err(format!(
            "Pre-flight check failed: {} model is not configured. Please select or specify a model in settings.",
            role.name()
        ));
    }
    if !trimmed.contains('/') {
        return Err(format!(
            "Pre-flight check failed: {} model '{}' is missing a provider prefix (e.g. 'openai/{}' or 'opencode-go/{}'). Please specify the fully qualified provider/model identifier in settings.",
            role.name(),
            trimmed,
            trimmed,
            trimmed
        ));
    }
    let fallback_provider = trimmed.split('/').next().unwrap_or("");
    if fallback_provider.is_empty() {
        return Err(format!(
            "Pre-flight check failed: Invalid model identifier '{}'.",
            trimmed
        ));
    }

    #[cfg(not(feature = "fixture"))]
    {
        let catalog = _catalog.get_or_init(_fetch_catalog);
        if let Some(resp) = catalog {
            if let Some(providers) = resp
                .get("result")
                .and_then(|r| r.get("providers"))
                .and_then(|p| p.as_array())
            {
                let provider_id =
                    provider_for_model(providers, trimmed).unwrap_or(fallback_provider);
                if let Some(prov) = providers
                    .iter()
                    .find(|p| p.get("id").and_then(|i| i.as_str()) == Some(provider_id))
                {
                    let is_configured = prov
                        .get("configured")
                        .and_then(|c| c.as_bool())
                        .unwrap_or(false);
                    if !is_configured {
                        return Err(format!(
                            "Pre-flight check failed: Provider '{}' for model '{}' is not authenticated. Please configure API credentials or log in before starting planning.",
                            provider_id,
                            trimmed
                        ));
                    }
                }
            }
        }
    }

    Ok(())
}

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
    validate_planning_preflight(&config, Some("serial")).unwrap();
    let error = validate_planning_preflight(&config, Some("graph")).unwrap_err();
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
