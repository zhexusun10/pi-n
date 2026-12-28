//! Test builders exercise production request validation, callbacks and admission.
use super::*;
use crate::api_contract::PlannerRequest;

pub(in crate::server) struct FixturePlan {
    request: PlannerRequest,
}

pub(in crate::server) fn fixture_graph(goal: String, config: Config) -> FixturePlan {
    FixturePlan {
        request: PlannerRequest {
            goal,
            config,
            mode: Some("graph".into()),
            images: None,
            literal_slash: None,
            revision_run_id: None,
            continue_planning_id: None,
            edit_sequence: None,
            workbench_session_id: None,
            session_binding: None,
            opening_ticket: None,
            command_instance: None,
            request_id: None,
        },
    }
}

pub(in crate::server) fn fixture_direct(goal: String, config: Config) -> FixturePlan {
    let mut plan = fixture_graph(goal, config);
    plan.request.mode = Some("serial".into());
    plan
}

impl FixturePlan {
    pub(in crate::server) fn revision(mut self, run: Option<String>) -> Self {
        self.request.revision_run_id = run;
        self
    }

    pub(in crate::server) fn continuation(mut self, planning: Option<&str>) -> Self {
        self.request.continue_planning_id = planning.map(str::to_owned);
        self
    }

    pub(in crate::server) fn images(mut self, images: Option<Vec<ImageAttachment>>) -> Self {
        self.request.images = images;
        self
    }

    pub(in crate::server) fn run(self, service: &Arc<Service>) -> PlanningResult {
        self.observe(
            service,
            Callbacks {
                started: &mut |_, _| {},
                route: &mut |_| {},
                line: &mut |_| {},
                preview: None,
            },
        )
    }

    pub(in crate::server) fn observe(
        self,
        service: &Arc<Service>,
        callbacks: Callbacks<'_>,
    ) -> PlanningResult {
        let turn = TurnRequest::try_from(self.request)
            .map_err(|error| (ApiError::invalid(error), None))?;
        turn.submit(service, callbacks)
            .map(CapturedSnapshot::into_state)
            .map_err(api_transport::planning_error)
    }
}
