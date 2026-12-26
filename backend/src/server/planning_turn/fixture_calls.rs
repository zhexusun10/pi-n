//! Test builders exercise production request validation, callbacks and admission.
use super::*;
use crate::api_contract::PlannerRequest;

pub(in crate::server) struct FixturePlan {
    request: PlannerRequest,
    review: bool,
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
            extension_draft_id: None,
        },
        review: false,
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

    pub(in crate::server) fn review(mut self) -> Self {
        self.review = true;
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
        let mut turn = TurnRequest::try_from(self.request)
            .map_err(|error| (ApiError::invalid(error), None))?;
        if self.review {
            let TurnTarget::Revision(run) = turn.target else {
                panic!("missing review owner")
            };
            turn.target = TurnTarget::Review(run);
        }
        turn.submit(service, callbacks)
    }
}
