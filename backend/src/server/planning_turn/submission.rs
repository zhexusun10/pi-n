//! Resolve the Run and reserve the workbench together. Only preparation
//! can commit this reservation; a transport can drop it, never accept it.
use super::*;
use api_transport::ReceiptGuard;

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
    receipt: Option<&'a mut ReceiptGuard>,
    #[cfg(not(feature = "fixture"))]
    home: Option<crate::engine::home::Reservation>,
    #[cfg(not(feature = "fixture"))]
    pub(super) first_turn: Option<crate::engine::home::FirstTurnBinding>,
}

impl TurnRequest {
    /// Called before opening a stream so lookup contention is still an
    /// undispatched operation, not an error on an already admitted turn.
    pub(in crate::server) fn route(self, primary: &Arc<Service>) -> ApiResult<RoutedTurn> {
        validate_planning_preflight(&self.config, Some(self.target.mode()))?;
        let owner = match &self.target {
            TurnTarget::New { workbench: Some(_), .. } => return self.on_service(primary),
            TurnTarget::New { .. } => service_for_run(primary, &Uuid::new_v4().to_string(), true)?,
            target => service_for_run(primary, target.run_id().ok_or("Missing Planner Run")?, false)?,
        };
        self.on_service(&owner)
    }

    pub(super) fn on_service(self, service: &Arc<Service>) -> ApiResult<RoutedTurn> {
        #[cfg(feature = "fixture")]
        if matches!(self.target, TurnTarget::New { workbench: Some(_), .. }) {
            return Err(ApiError::new(ErrorCode::SessionNotFound, "No workbench Pi host"));
        }
        #[cfg(not(feature = "fixture"))]
        if let TurnTarget::New { workbench: Some(workbench), mode } = &self.target {
            let reservation = crate::engine::home::reserve(
                workbench, &self.config, mode, &self.goal, self.images.as_deref(),
            )?;
            let owner = service_for_run(service, reservation.run_id(), true)?;
            return Ok(RoutedTurn { service: owner, request: self, home: Some(reservation) });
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
        { self.home.as_ref().map(|reservation| reservation.input()) }
        #[cfg(feature = "fixture")]
        { None }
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
        let transfer = {
            let home = &mut self.home;
            let owner = &mut self.first_turn;
            home.is_some().then(|| {
                Box::new(move || {
                    *owner = home.take().map(|reservation| reservation.commit());
                }) as Box<dyn FnOnce() + '_>
            })
        };
        #[cfg(feature = "fixture")]
        let transfer = None;
        let run = running.run_id.as_deref().ok_or_else(|| ApiError::internal("Missing planning Run"))?;
        let start = |receipt: Option<&crate::store::CommandReceipt>| {
            runtime.start_planning(
                input.original_goal.clone(),
                input.request.config.clone(),
                running.clone(),
                input.kind == TurnKind::New,
                receipt,
                transfer,
            ).map_err(ApiError::internal)
        };
        match self.receipt.as_deref_mut() {
            Some(guard) => guard.commit_planning(
                &input.root, input.request.target.run_id(), run, &running.planning_id,
                |receipt| start(Some(receipt)),
            ),
            None => start(None),
        }?;
        #[cfg(not(feature = "fixture"))]
        if let Some(first) = self.first_turn.take_if(|first| first.role() == PiRole::NodeAgent) {
            runtime.adopt_direct(first);
        }
        Ok(())
    }

    pub(super) fn publish_existing(&mut self, run: &str, planning: &str) {
        if let Some(guard) = self.receipt.as_deref_mut() {
            guard.planner_started(run, planning);
        }
    }
}

impl RoutedTurn {
    pub(in crate::server) fn submit(
        self,
        receipt: Option<&mut ReceiptGuard>,
        callbacks: Callbacks<'_>,
    ) -> PlanningResult<CapturedSnapshot> {
        let acquire = || -> ApiResult<Lifecycle> {
            #[cfg(feature = "fixture")]
            if self.request.config.engine != "pi" {
                return Err("Automatic planning requires the Execution Instance Engine".into());
            }
            if let Some(guard) = &receipt {
                guard.authorize(&receipt_owner(&self.service)?, "plan_goal_stream")?;
            }
            let lifecycle = Lifecycle::acquire(&self.service, self.request.target.run_id().is_some())?;
            #[cfg(not(feature = "fixture"))]
            if self.home.as_ref().is_some_and(|home| home.run_id() != lifecycle.owner) {
                return Err(ApiError::new(ErrorCode::SessionInUse, "Workbench session already has a Run"));
            }
            Ok(lifecycle)
        };
        let lifecycle = acquire().map_err(|error| (error.before_planning_admission(), None))?;
        let pending = PendingAdmission {
            receipt,
            #[cfg(not(feature = "fixture"))]
            home: self.home,
            #[cfg(not(feature = "fixture"))]
            first_turn: None,
        };
        run_reserved(lifecycle, self.request, pending, callbacks)
    }
}
