//! Direct admission. Only an explicit, committed opening can hand its Run to
//! the driver. The HTTP lifetime ends at admission, independent of execution.
use super::*;
use crate::api_contract::{DirectRequest, WorkbenchTurn};
use crate::store::CommitError;
use api_transport::ReceiptGuard;

#[cfg(all(test, feature = "fixture"))]
mod tests;

pub(super) fn start(
    primary: &Arc<Service>,
    input: DirectRequest,
    receipt: Option<&mut ReceiptGuard>,
) -> ApiResult<CapturedSnapshot> {
    admit(primary, None, input, receipt).map_err(|mut error| {
        // Projection errors after T1 are handled separately by the registry.
        if error.code == ErrorCode::InternalError {
            error.code = ErrorCode::DirectNotAdmitted;
        }
        error
    })
}

/// A Hook allocates its destination before invoking its handler. It must use
/// the same service, including when a concurrent deletion wins during setup.
pub(super) fn start_reserved(
    service: &Arc<Service>,
    owner: &str,
    input: DirectRequest,
) -> ApiResult<CapturedSnapshot> {
    let result = admit(service, Some(owner.to_owned()), input, None);
    // The Hook may have reserved its empty child even before preflight.
    if result.is_err() {
        if let Ok(mut runtime) = service.runtime.lock() {
            discard_opening(service, &mut runtime, owner);
        }
    }
    result
}

fn preflight(input: &DirectRequest) -> ApiResult<()> {
    let config = &input.config;
    if !has_message_content(&input.goal, input.images.as_deref()) {
        return Err(ApiError::invalid("Enter a message"));
    }
    #[cfg(feature = "fixture")]
    if config.engine != "pi" || config.pi_command.trim().is_empty() {
        return Err(ApiError::invalid("Direct requires a configured Pi engine"));
    }
    for image in input.images.iter().flatten() {
        let bytes = crate::codec::decode_base64(
            &image.data, false, crate::attachment_inputs::MAX_ATTACHMENT_IMAGE_BYTES as usize,
        ).map_err(|_| ApiError::invalid("Invalid or oversized image"))?;
        // A prepared Pi call binds the exact MIME spelling and bytes.
        // The preview renderer's raster formats do not define this contract.
        if image.r#type != "image" || bytes.is_empty()
            || !image.mime_type.split_once('/').is_some_and(|(kind, subtype)|
                kind.eq_ignore_ascii_case("image") && !subtype.trim().is_empty())
        {
            return Err(ApiError::invalid("Invalid image input"));
        }
    }
    crate::workspace::validate_binding(std::path::Path::new(&config.repository))?;
    validate_models(&Config::from(config), opening::provider_catalog)?;
    Ok(())
}

pub(super) fn validate_models(
    config: &Config,
    fetch_catalog: impl Fn() -> Option<serde_json::Value>,
) -> Result<(), String> {
    crate::runtime::validate_run_settings(config)?;
    opening::validate_models(config, &[PiRole::NodeAgent], fetch_catalog)
}

fn admit(
    primary: &Arc<Service>,
    reserved: Option<String>,
    mut input: DirectRequest,
    receipt: Option<&mut ReceiptGuard>,
) -> ApiResult<CapturedSnapshot> {
    let workbench = opening::workbench(
        input.workbench_session_id.take(),
        input.session_binding.take(),
        input.opening_ticket.take(),
    )?;
    if reserved.is_some() && workbench.is_some() {
        return Err(ApiError::invalid("A reserved Hook cannot take a Home input"));
    }
    preflight(&input)?;
    let gates = opening::Gates::new(primary, &input.config.repository)?;
    let _opening = gates.enter()?;
    if let Some(guard) = receipt.as_ref() {
        guard.authorize(&receipt_owner(primary)?, "start_direct")?;
    }
    let source = source_lock(std::path::Path::new(&input.config.repository))?;
    let mut launch = Launch::reserve(workbench, &input)?;
    let _source = source.lock()?;
    let (service, run) = if let Some(owner) = reserved {
        (primary.clone(), owner)
    } else {
        // Home already allocated the identity, before any child service exists.
        let owner = launch.owner().map(str::to_owned).unwrap_or_else(|| Uuid::new_v4().to_string());
        (service_for_run(primary, &owner, true)?, owner)
    };
    let mut runtime = service.runtime.lock()?;
    if service.driving.load(Ordering::Acquire) || service.planning.load(Ordering::Acquire)
        || runtime.state.run_id != run || !runtime.state.events.is_empty()
    {
        return Err(ApiError::new(ErrorCode::SessionInUse, "This session already has a Run"));
    }
    if let Err(error) = commit_opening(&mut runtime, &run, input, &mut launch, receipt) {
        discard_opening(&service, &mut runtime, &run);
        return Err(error);
    }
    #[cfg(not(feature = "fixture"))]
    if let Some(first) = launch.first.take() {
        runtime.adopt_direct(first);
    }
    // The snapshot describes T1, even if the driver finishes before the
    // response arrives. Driver reservation uses this same locked projection.
    let snapshot = runtime.capture_snapshot();
    drop(_source);
    RunLifecycle::Schedule.finalize(&service, runtime, &run);
    Ok(snapshot)
}

fn commit_opening(
    runtime: &mut Runtime,
    run: &str,
    input: DirectRequest,
    launch: &mut Launch,
    receipt: Option<&mut ReceiptGuard>,
) -> ApiResult<()> {
    let origin = launch.origin();
    let plan = runtime.prepare_direct(
        run, input.goal, input.config, input.images.filter(|images| !images.is_empty()),
        input.literal_slash.unwrap_or(false), origin,
    )?;
    let root = runtime.root.clone();
    let admission = std::time::Instant::now();
    let commit = |receipt: Option<&crate::store::CommandReceipt>| {
        let result = plan.commit(runtime, receipt, Box::new(|| launch.transfer(admission)));
        match result {
            Ok(()) => Ok(()),
            Err(CommitError::RolledBack(error)) => Err(ApiError::new(ErrorCode::DirectNotAdmitted, error)),
            Err(CommitError::Unknown(error)) => {
                launch.isolate();
                runtime.verify_direct_commit(origin, receipt).map_err(|verification| {
                    ApiError::new(ErrorCode::OperationOutcomeUnknown,
                        format!("Cannot confirm Direct admission: {error}. {verification}"))
                })?;
                launch.transfer(admission);
                Ok(())
            }
        }
    };
    match receipt {
        Some(guard) => guard.commit_opening(&root, run, |receipt| commit(Some(receipt))),
        None => commit(None),
    }
}

#[derive(Default)]
struct Launch {
    #[cfg(not(feature = "fixture"))]
    home: Option<crate::engine::home::Reservation>,
    #[cfg(not(feature = "fixture"))]
    first: Option<crate::engine::home::FirstTurnBinding>,
}

impl Launch {
    fn reserve(workbench: Option<WorkbenchTurn>, input: &DirectRequest) -> ApiResult<Self> {
        let Some(workbench) = workbench else { return Ok(Self::default()) };
        #[cfg(feature = "fixture")]
        {
            let _ = (workbench, input);
            Err(ApiError::new(ErrorCode::SessionNotFound, "No workbench Pi host"))
        }
        #[cfg(not(feature = "fixture"))]
        {
            let home = crate::engine::home::reserve(
                &workbench, &Config::from(&input.config), "serial", &input.goal, input.images.as_deref(),
            )?;
            Ok(Self { home: Some(home), first: None })
        }
    }

    fn owner(&self) -> Option<&str> {
        #[cfg(not(feature = "fixture"))]
        if let Some(home) = &self.home {
            return Some(home.run_id());
        }
        None
    }

    fn origin(&self) -> DirectOrigin {
        #[cfg(not(feature = "fixture"))]
        if let Some(home) = &self.home {
            return match home.input() {
                WorkbenchInput::Prompt => DirectOrigin::HomePrompt,
                WorkbenchInput::Prepared => DirectOrigin::HomePrepared,
            };
        }
        DirectOrigin::Standalone
    }

    fn isolate(&mut self) {
        #[cfg(not(feature = "fixture"))]
        if let Some(home) = &mut self.home {
            home.isolate();
        }
    }

    fn transfer(&mut self, _started: std::time::Instant) {
        #[cfg(not(feature = "fixture"))]
        if let Some(home) = self.home.take() {
            self.first = Some(home.transfer(_started));
        }
    }
}
