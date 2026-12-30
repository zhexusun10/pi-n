//! Shared opening boundary. Creation owns no process or inference slot.
//! Only the short handoff is capacity limited, independently of SSE streams.
use super::*;
use crate::api_contract::{WorkbenchSessionRef, WorkbenchTurn};
use std::sync::{atomic::AtomicUsize, RwLock, RwLockReadGuard};

/// Check the durable entry before constructing a service for a historical
/// Run. Opening a cold Runtime also performs interruption recovery.
pub(super) fn is_direct(service: &Arc<Service>, run: &str) -> ApiResult<bool> {
    let root = service_data_root(service).map_err(ApiError::internal)?;
    let reader = history_reader(&root).map_err(ApiError::internal)?;
    if !reader.contains_run(run).map_err(ApiError::internal)? {
        return Err(ApiError::run_not_found());
    }
    reader.direct_entry(run).map_err(ApiError::internal)
}

pub(super) fn workbench(
    id: Option<String>,
    binding: Option<String>,
    ticket: Option<String>,
) -> Result<Option<WorkbenchTurn>, String> {
    match (id, binding, ticket) {
        (None, None, None) => Ok(None),
        (Some(workbench_session_id), Some(session_binding), opening_ticket)
            if commands::input::workbench_id(&workbench_session_id)
                && commands::input::canonical_uuid(&session_binding)
                && opening_ticket.as_deref().is_none_or(commands::input::canonical_uuid) =>
        {
            Ok(Some(WorkbenchTurn {
                session: WorkbenchSessionRef { workbench_session_id, session_binding },
                opening_ticket,
            }))
        }
        _ => Err("Expected a bound workbench session for a first turn".into()),
    }
}

pub(super) fn bounded_config(mut config: Config) -> Config {
    config.max_feedback = config.max_feedback.min(MAX_FEEDBACK);
    config.max_parallel = config.max_parallel.min(MAX_GRAPH_NODE_WORKERS);
    config
}

static OPENINGS: AtomicUsize = AtomicUsize::new(0);
const MAX_OPENINGS: usize = 8;

pub(super) struct Gates {
    construction: Arc<RwLock<()>>,
    project: Arc<RwLock<()>>,
}

pub(super) struct Permit<'a> {
    _construction: RwLockReadGuard<'a, ()>,
    _project: RwLockReadGuard<'a, ()>,
}

impl Drop for Permit<'_> {
    fn drop(&mut self) {
        OPENINGS.fetch_sub(1, Ordering::Release);
    }
}

impl Gates {
    pub(super) fn new(service: &Arc<Service>, repository: &str) -> ApiResult<Self> {
        Ok(Self {
            construction: construction_gate(service).map_err(ApiError::internal)?,
            project: app_context(service)?.binding_gate(repository).map_err(ApiError::internal)?,
        })
    }

    /// Match deletion's lock order. The caller holds the Run mutex from the
    /// final identity check until the next owner has taken responsibility.
    pub(super) fn enter(&self) -> ApiResult<Permit<'_>> {
        let construction = self.construction.try_read().map_err(|_| ApiError::lookup_busy())?;
        let project = self.project.try_read().map_err(|_| {
            ApiError::conflict("Project removal in progress; retry the operation")
        })?;
        OPENINGS.try_update(Ordering::Acquire, Ordering::Relaxed, |current| {
            (current < MAX_OPENINGS).then_some(current + 1)
        }).map_err(|_| ApiError::new(ErrorCode::CapacityExceeded, "Too many concurrent Run openings"))?;
        Ok(Permit { _construction: construction, _project: project })
    }
}

pub(super) fn provider_catalog() -> Option<serde_json::Value> {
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
}

/// Preserve role order and avoid a second catalog request during preflight.
pub(super) fn validate_models(
    config: &dyn crate::engine::PiConfig,
    roles: &[PiRole],
    fetch_catalog: impl Fn() -> Option<serde_json::Value>,
) -> Result<(), String> {
    let catalog = std::cell::OnceCell::new();
    for &role in roles {
        let model = PiModelConfig::resolve(role, config);
        validate_role_model_preflight(role, &model.model, &catalog, &fetch_catalog)?;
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
        // Match even a bare provider so a missing model cannot fall through
        // to a shorter provider (e.g. "http:" for a URL).
        .filter(|id| {
            !id.is_empty() && model
                .strip_prefix(id)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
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
    let check_model = |provider: &str| {
        if provider.is_empty() || trimmed.len() <= provider.len() + 1 {
            return Err(format!(
                "Pre-flight check failed: Invalid model identifier '{trimmed}'. Expected provider/model."
            ));
        }
        Ok(())
    };
    check_model(fallback_provider)?;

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
                check_model(provider_id)?;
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
                            "Pre-flight check failed: Provider '{}' for model '{}' is not authenticated. Please configure API credentials or log in before starting a Run.",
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
