//! Resolve the Run and reserve the workbench together. Only preparation
//! can commit this reservation; a transport can drop it, never accept it.
use super::*;
use std::path::Path;

/// An optional journal can participate in admission, never drive execution.
/// Initial starts share the Runtime transaction; existing graphs have no
/// PlanningStarted transaction and publish their identity separately.
pub(in crate::server) type CommitStart<'a> =
    Box<dyn FnOnce(&crate::store::CommandReceipt) -> ApiResult<()> + 'a>;

pub(in crate::server) trait AdmissionJournal {
    fn authorize_turn(&self, service: &Arc<Service>) -> ApiResult<()>;
    fn commit_initial(
        &mut self,
        root: &Path,
        source: Option<&str>,
        run: &str,
        planning: &str,
        commit: CommitStart<'_>,
    ) -> ApiResult<()>;
    fn publish_existing(&mut self, run: &str, planning: &str);
}

#[cfg(all(test, feature = "fixture"))]
mod tests;

pub(in crate::server) struct RoutedTurn {
    service: Arc<Service>,
    request: TurnRequest,
    #[cfg(not(feature = "fixture"))]
    home: Option<crate::engine::home::Reservation>,
}

#[derive(Default)]
pub(super) struct PendingAdmission<'a> {
    journal: Option<&'a mut dyn AdmissionJournal>,
    #[cfg(not(feature = "fixture"))]
    home: Option<crate::engine::home::Reservation>,
    #[cfg(not(feature = "fixture"))]
    pub(super) first_turn: Option<crate::engine::home::FirstTurnBinding>,
}

impl TurnRequest {
    /// ACP, hooks and synchronous openings already own their Run service.
    pub(in crate::server) fn submit(
        self,
        service: &Arc<Service>,
        callbacks: Callbacks<'_>,
    ) -> TurnResult {
        self.on_service(service)
            .map_err(TurnFailure::Rejected)?
            .submit(None, callbacks)
    }

    /// Called before opening a stream so lookup contention is still an
    /// undispatched operation, not an error on an already admitted turn.
    pub(in crate::server) fn route(self, primary: &Arc<Service>) -> ApiResult<RoutedTurn> {
        validate_planning_preflight(&self.config, Some(self.target.mode()))?;
        let owner = match &self.target {
            TurnTarget::New {
                workbench: Some(_), ..
            } => return self.on_service(primary),
            TurnTarget::New { .. } => service_for_run(primary, &Uuid::new_v4().to_string(), true)?,
            target => service_for_run(
                primary,
                target.run_id().ok_or("Missing Planner Run")?,
                false,
            )?,
        };
        self.on_service(&owner)
    }

    fn on_service(self, service: &Arc<Service>) -> ApiResult<RoutedTurn> {
        #[cfg(feature = "fixture")]
        if matches!(
            self.target,
            TurnTarget::New {
                workbench: Some(_),
                ..
            }
        ) {
            return Err(ApiError::new(
                ErrorCode::SessionNotFound,
                "No workbench Pi host",
            ));
        }
        #[cfg(not(feature = "fixture"))]
        if let TurnTarget::New {
            workbench: Some(workbench),
            mode,
        } = &self.target
        {
            let reservation = crate::engine::home::reserve(
                workbench,
                &self.config,
                mode,
                &self.goal,
                self.images.as_deref(),
            )?;
            let owner = service_for_run(service, reservation.run_id(), true)?;
            return Ok(RoutedTurn {
                service: owner,
                request: self,
                home: Some(reservation),
            });
        }
        Ok(RoutedTurn {
            service: service.clone(),
            request: self,
            #[cfg(not(feature = "fixture"))]
            home: None,
        })
    }
}

impl PendingAdmission<'_> {
    /// The Pi-acknowledged claim, not a request field, determines whether
    /// the recorded goal is a display title or a prompt.
    pub(super) fn workbench_input(&self) -> Option<WorkbenchInput> {
        #[cfg(not(feature = "fixture"))]
        {
            self.home.as_ref().map(|reservation| reservation.input())
        }
        #[cfg(feature = "fixture")]
        {
            None
        }
    }

    /// Borrow the reservation until COMMIT. If the batch fails, its owner
    /// drops it *after* the Runtime lock and receipt publication gate unwind.
    pub(super) fn start(
        &mut self,
        runtime: &mut Runtime,
        input: &Admitted,
        running: &PlanningSummary,
    ) -> ApiResult<()> {
        #[cfg(not(feature = "fixture"))]
        let mut handoff = None;
        #[cfg(not(feature = "fixture"))]
        let transfer = {
            let mark = &mut handoff;
            let home = &mut self.home;
            let owner = &mut self.first_turn;
            home.is_some().then(|| {
                Box::new(move || {
                    let committed = std::time::Instant::now();
                    *owner = home.take().map(|reservation| reservation.commit());
                    *mark = Some((committed, committed.elapsed()));
                }) as Box<dyn FnOnce() + '_>
            })
        };
        #[cfg(feature = "fixture")]
        let transfer = None;
        let run = running
            .run_id
            .as_deref()
            .ok_or_else(|| ApiError::internal("Missing planning Run"))?;
        #[cfg(not(feature = "fixture"))]
        let admission = std::time::Instant::now();
        let start = |receipt: Option<&crate::store::CommandReceipt>| {
            runtime
                .start_planning(
                    input.original_goal.clone(),
                    input.request.config.clone(),
                    running.clone(),
                    input.kind == TurnKind::New,
                    receipt,
                    transfer,
                )
                .map_err(ApiError::internal)
        };
        match self.journal.as_deref_mut() {
            Some(journal) => journal.commit_initial(
                &input.root,
                input.request.target.run_id(),
                run,
                &running.planning_id,
                Box::new(|receipt| start(Some(receipt))),
            ),
            None => start(None),
        }?;
        #[cfg(not(feature = "fixture"))]
        if let Some((committed, transfer)) = handoff {
            crate::engine::home::trace_stage(
                run,
                "admission_commit",
                committed.duration_since(admission),
            );
            crate::engine::home::trace_stage(run, "binding_transfer", transfer);
        }
        #[cfg(not(feature = "fixture"))]
        if let Some(first) = self
            .first_turn
            .take_if(|first| first.role() == PiRole::NodeAgent)
        {
            runtime.adopt_direct(first);
        }
        Ok(())
    }

    pub(super) fn publish_existing(&mut self, run: &str, planning: &str) {
        if let Some(journal) = self.journal.as_deref_mut() {
            journal.publish_existing(run, planning);
        }
    }
}

impl RoutedTurn {
    fn acquire(&self, journal: Option<&dyn AdmissionJournal>) -> ApiResult<Lifecycle> {
        #[cfg(feature = "fixture")]
        if self.request.config.engine != "pi" {
            return Err("Automatic planning requires the Execution Instance Engine".into());
        }
        if let Some(journal) = journal {
            journal.authorize_turn(&self.service)?;
        }
        let lifecycle = Lifecycle::acquire(&self.service, self.request.target.run_id().is_some())?;
        #[cfg(not(feature = "fixture"))]
        if self
            .home
            .as_ref()
            .is_some_and(|home| home.run_id() != lifecycle.owner)
        {
            return Err(ApiError::new(
                ErrorCode::SessionInUse,
                "Workbench session already has a Run",
            ));
        }
        Ok(lifecycle)
    }

    pub(in crate::server) fn submit(
        self,
        journal: Option<&mut dyn AdmissionJournal>,
        callbacks: Callbacks<'_>,
    ) -> TurnResult {
        let lifecycle = self
            .acquire(journal.as_deref())
            .map_err(TurnFailure::Rejected)?;
        let pending = PendingAdmission {
            journal,
            #[cfg(not(feature = "fixture"))]
            home: self.home,
            #[cfg(not(feature = "fixture"))]
            first_turn: None,
        };
        run_reserved(lifecycle, self.request, pending, callbacks)
    }
}

/// Reserve any saved Pi input before publication. A failed start drops the
/// reservation; after publication only the admitted turn can consume it.
pub(super) fn publish_turn(
    lifecycle: &Lifecycle,
    request: TurnRequest,
    pending: PendingAdmission<'_>,
) -> ApiResult<Turn> {
    let input = admission::admit(lifecycle, request)?;
    // A saved Planner can also have a native input before a revision,
    // continuation or background review. Arbitrate before publishing it.
    #[cfg(not(feature = "fixture"))]
    let saved = if let Some(run) = input.request.target.run_id() {
        let command = match &input.request.target {
            TurnTarget::CommandRevision {
                instance, ticket, ..
            } => Some((instance.as_str(), ticket.as_str())),
            _ => None,
        };
        crate::engine::idle::reserve_planner(
            run,
            &input.repository,
            command,
            &input.request.goal,
            input.request.images.as_deref(),
        )
        .map_err(ApiError::conflict)?
    } else {
        None
    };
    #[cfg(feature = "fixture")]
    if matches!(input.request.target, TurnTarget::CommandRevision { .. }) {
        return Err(ApiError::conflict("No resident Pi host"));
    }
    let turn = preparation::prepare_turn(lifecycle, input, pending)?;
    #[cfg(not(feature = "fixture"))]
    let mut turn = turn;
    #[cfg(not(feature = "fixture"))]
    if let Some(reservation) = saved {
        turn.launch = reservation
            .commit()
            .map(crate::engine::LaunchBinding::Saved);
    }
    Ok(turn)
}
