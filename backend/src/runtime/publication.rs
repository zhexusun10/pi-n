//! Publication lifecycle and native result descriptors.
use crate::model::RunPhase;
use super::*;

impl Runtime {
    pub(super) fn recover_publication(&mut self) -> Result<(), String> {
        if self.state.review_graph.is_some() {
            if let Some(mut planning) = self.state.planning.clone() {
                planning.fail("Backend stopped during post-task Planner review. Saved output is preserved; send a follow-up to continue.");
                let approval_required = self
                    .state
                    .nodes
                    .values()
                    .any(|node| node.status != "completed");
                self.emit(EventKind::PlannerReviewFinished {
                    planning,
                    approval_required,
                })?;
                if self.state.phase == RunPhase::Completed {
                    let _ = self.prune_stale_environment_snapshots();
                }
            }
        }
        if let Some(execution) = self
            .state
            .result_execution
            .as_ref()
            .filter(|e| e.status == "running")
        {
            self.emit(EventKind::ResultExecutionFailed { generation: execution.input.generation.clone(), error: "Native result execution was interrupted; partial workspace retained for explicit retry".into() })?;
        }
        let interrupted: Vec<String> = self
            .state
            .mergers
            .iter()
            .filter(|e| e.status == "running")
            .map(|e| e.id.clone())
            .collect();
        for execution_id in interrupted {
            let publication_merge = self
                .state
                .mergers
                .iter()
                .any(|e| e.id == execution_id && e.node == "merger");
            self.emit(EventKind::MergerFailed {
                execution_id,
                output_bytes: 0,
                metrics: None,
                error: ExecutionFailure::new(FailureKind::HostInterrupted, if publication_merge {
                    "Merger interrupted; inspect the merge and retry publication."
                } else {
                    "Merger interrupted; inspect the node worktree and rerun or resolve it."
                }),
            })?;
        }
        // If the original transaction won, the journal may already be
        // retired. Only an immediately adjacent final handoff can still owe
        // settlement. Never infer it from a historical published_head.
        if self.state.phase == RunPhase::Running
            && self.can_settle_delivery(&[])
            && matches!(self.state.events.last().map(|event| &event.kind),
                Some(EventKind::PublicationCompleted { head })
                    if self.state.publication.as_ref().and_then(|p| p.head.as_ref()) == Some(head))
        {
            self.commit_recovered_publication(vec![EventKind::Settled])?;
        } else if self.state.phase.publishing() {
            match self.recovered_delivery_events() {
                Ok(events) => self.commit_recovered_publication(events)?,
                Err(reason) => self.emit(EventKind::PublicationFailed {
                    error: format!("Publication interrupted; installation unknown. Manually verify the original branch, HEAD, index and files before retrying. {reason}"),
                })?,
            }
        }
        Ok(())
    }

    /// A DAG handoff owns only its pinned inputs. Disjoint private
    /// workers can still be draining when the source writer starts.
    pub(crate) fn publication_ready(&self, peers_running: bool) -> bool {
        self.state.phase == RunPhase::Publishing
            && (!peers_running || self.state.planner_workspaces())
    }

    /// An error, like success, belongs to a single durable handoff. A
    /// retry can already own the same Run, repository and set of heads.
    pub(crate) fn fail_publication_attempt(
        &mut self, run: &str, start: i64, error: String,
    ) -> Result<(), String> {
        if self.state.run_id != run || !self.state.phase.publishing() { return Ok(()); }
        let publication = self.state.publication.as_ref().ok_or("Missing publication state")?;
        if self.publication_start(run, publication)? != start { return Ok(()); }
        self.emit(EventKind::PublicationFailed { error })
    }

    /// The scheduler freezes the exact inputs before launching the worker.
    /// A later attempt can reuse the same heads, but not this completion.
    pub(crate) fn publication_start(
        &self,
        run: &str,
        publication: &crate::model::Publication,
    ) -> Result<i64, String> {
        let start = self.state.events.iter().rev().find(|event| matches!(
            event.kind,
            EventKind::PublicationStarted { .. } | EventKind::PublicationCompleted { .. }
                | EventKind::PublicationFailed { .. }
        )).ok_or("Missing publication start")?;
        if self.state.run_id != run || !self.state.phase.publishing() || start.sequence <= 0
            || start.timestamp != publication.started_at || publication.heads.is_empty()
            || !matches!(&start.kind, EventKind::PublicationStarted { repository, heads }
                if heads == &publication.heads && repository == &publication.repository)
            || self.state.publication.as_ref().is_none_or(|current|
                current.heads != publication.heads || current.repository != publication.repository
                    || current.started_at != start.timestamp)
        {
            return Err("Stale publication worker cannot complete another receipt".into());
        }
        Ok(start.sequence)
    }

    fn recovered_delivery_events(&self) -> Result<Vec<EventKind>, String> {
        let publication = self.state.publication.as_ref().ok_or("Missing publication")?;
        let repository = Path::new(&publication.repository);
        if self.state.phase != RunPhase::Publishing || self.is_serial()
            || self.state.config.as_ref().is_none_or(|config|
                !crate::path_identity::same_repository_binding(&config.repository, &publication.repository))
        {
            return Err("Missing original publication target".into());
        }
        let run = &self.state.run_id;
        let start = self.publication_start(run, publication)?;
        let delivery = crate::graph_merge::RunDelivery::new(&self.root, run, start, publication)?;
        let branch = self.source_binding().ok_or("Missing original source binding")?.resolve(repository)?;
        let head = delivery.verify(publication, branch.as_deref())?;
        let mut events = vec![EventKind::PublicationCompleted { head }];
        // Handoff normally returns control to the scheduler. Only settle a
        // covered final batch; never start a successor or undo a Stop.
        if self.state.batch_handoff.is_some() && self.can_settle_delivery(&publication.heads) {
            events.push(EventKind::Settled);
        }
        Ok(events)
    }

    fn can_settle_delivery(&self, heads: &[String]) -> bool {
        let activity = self.state.activity_facts();
        self.state.approved && !self.state.paused && !self.state.stop_requested
            && self.state.preview_graph.is_none() && !activity.planner_running
            && !activity.has_active_executions() && self.state.results_covered_by(heads)
    }

    /// A failed DAG write-back can still have disjoint private workers. Retry
    /// must enforce the same ownership checks as first publication, including
    /// a fresh path check in case a retained directory was rebound.
    pub(crate) fn can_overlap_publication_retry(&self) -> bool {
        self.state.can_overlap_publication_retry()
    }

    pub fn retry_publication(&mut self) -> Result<(), String> {
        let events = self.publication_retry_events()?;
        self.emit_outputs(events)
    }

    pub(crate) fn publication_retry_events(&self) -> Result<Vec<EventKind>, String> {
        // An invalidated attempt may still be draining after its node left
        // the running state. Check live executions, not only node statuses.
        if self.state.activity_facts().has_active_executions()
            && !self.can_overlap_publication_retry()
        {
            return Err(
                "Wait for active executions or mergers to finish before retrying publication"
                    .into(),
            );
        }
        if self.state.phase != RunPhase::PublicationFailed {
            return Err("Only failed publication can be retried".into());
        }
        let publication = self
            .state
            .publication
            .clone()
            .ok_or("No publication to retry")?;
        // Heads a completed publication already merged stay out of the retry:
        // the source snapshot carries their files and the published snapshot's
        // Git objects may be reclaimed, so re-merging them would fail forever.
        let heads = match self.state.published_head.clone() {
            Some(published_head) => {
                let heads =
                    Self::undelivered_heads(&self.state.published_heads, &publication.heads);
                if heads.is_empty()
                    && self
                        .state
                        .batch_handoff
                        .as_ref()
                        .is_none_or(|handoff| handoff.recovery_execution_ids.is_empty())
                {
                    // Nothing new to deliver: restore the completed phase and mark
                    // the record successful without touching reclaimed Git state.
                    return Ok(vec![EventKind::PublicationCompleted {
                        head: published_head,
                    }]);
                }
                heads
            }
            None => publication.heads,
        };
        workspace::validate_binding(Path::new(&publication.repository))?;
        Ok(vec![EventKind::PublicationStarted {
            repository: publication.repository,
            heads,
        }])
    }

    /// Publication consumes sealed commits, never a sibling's live directory.
    /// Protect the source and the physical owners of the selected inputs; an
    /// independent private writer does not own either resource.
    pub(super) fn publication_blocker(&self, repository: &Path, heads: &[String]) -> Option<String> {
        self.state.publication_blocker(repository, heads)
    }

    /// Publication must never merge over a live writer, even when environment
    /// metadata cannot produce a launchable descriptor.
    pub(crate) fn publication_live_writer(&self) -> Result<Option<String>, String> {
        if self.state.config.is_none() {
            return Err("Missing config".into());
        }
        if self.state.planner_workspaces() && self.state.batch_handoff.is_some() {
            let publication = self.state.publication.as_ref().ok_or("Missing publication")?;
            return Ok(self.publication_blocker(Path::new(&publication.repository), &publication.heads));
        }
        if self.state.batch_handoff.is_some() || self.environments()?.is_none() {
            return Ok(None);
        }
        for (_, input) in self.terminal_results()? {
            if let Some(layout) = input.layout.as_deref() {
                if self.path_is_running(Path::new(layout)) {
                    return Ok(Some(layout.into()));
                }
            }
        }
        Ok(None)
    }

    /// Metadata-only reservation. All native scans and code preparation can run
    /// outside the actor, including independent terminal result publication.
    pub(crate) fn publication_environment_input(&self) -> Result<Option<PublicationJob>, String> {
        if self.state.batch_handoff.is_some()
            && !self.state.results_covered_by(
                self.state.publication.as_ref().map_or(&[], |p| p.heads.as_slice()),
            )
        {
            // A disjoint writer may have finished after this handoff pinned
            // its heads. Its result belongs to a later delivery, not this seal.
            return Ok(None);
        }
        let Some(store) = self.environments()? else {
            return Ok(None);
        };
        let config = self.state.config.as_ref().ok_or("Missing config")?;
        let independent = config
            .environment
            .as_ref()
            .is_some_and(|policy| policy.best_effort);
        let terminals = self.terminal_results()?;
        if terminals.is_empty() {
            return Ok(None);
        }
        let inputs = if independent {
            terminals
        } else {
            vec![(
                "$publication".into(),
                store.select("$publication", &terminals)
                    .map_err(workspace::PreparationError::into_message)?,
            )]
        };
        for (_, input) in &inputs {
            if self
                .state
                .environment_baseline
                .as_ref()
                .is_none_or(|base| base.domain != input.domain)
            {
                return Err("Publication input differs from the frozen native domain".into());
            }
            store.validate_result_metadata(input)?;
            let path = input
                .layout
                .as_deref()
                .ok_or("Published environment has no native layout")?;
            if self.path_is_running(Path::new(path)) {
                return Err("Cannot publish a launch descriptor over a live writer".into());
            }
        }
        Ok(Some(PublicationJob {
            run_id: self.state.run_id.clone(),
            repository: resolve_repository(&self.root, config)?,
            store,
            inputs,
            independent,
            previous_code_ref: self.state.published_head.clone(),
        }))
    }

    fn terminal_results(
        &self,
    ) -> Result<Vec<(String, crate::environment::CompositeResult)>, String> {
        self.state
            .graph
            .nodes
            .iter()
            // Completed shared-source terminals are already delivered and have
            // no native environment/result descriptor to publish after promotion.
            .filter(|node| self.state.nodes[&node.id].head.as_deref() != Some(""))
            .filter(|node| {
                !self
                    .state
                    .graph
                    .edges
                    .iter()
                    .any(|edge| !edge.feedback && edge.from == node.id)
            })
            .map(|node| {
                Ok((
                    node.id.clone(),
                    self.state.nodes[&node.id]
                        .result
                        .clone()
                        .ok_or("Terminal composite result is missing")?,
                ))
            })
            .collect()
    }

    pub(super) fn publication_descriptor(
        &self,
        head: &str,
    ) -> Result<Option<crate::environment::ResultDescriptor>, String> {
        self.publication_environment_input()?
            .map(|job| job.descriptor(head))
            .transpose()
    }
}

pub(crate) struct PublicationJob {
    pub(crate) run_id: String,
    pub(crate) inputs: Vec<(String, crate::environment::CompositeResult)>,
    repository: PathBuf,
    store: crate::environment::Environments,
    independent: bool,
    previous_code_ref: Option<String>,
}

impl PublicationJob {
    pub(crate) fn validate(&self) -> Result<(), String> {
        for (_, input) in &self.inputs {
            self.store.validate_result(input)?;
        }
        Ok(())
    }

    pub(crate) fn descriptor(
        &self,
        head: &str,
    ) -> Result<crate::environment::ResultDescriptor, String> {
        let mut entries = Vec::new();
        for (name, selected) in &self.inputs {
            let path = Path::new(
                selected
                    .layout
                    .as_deref()
                    .ok_or("Result has no native layout")?,
            );
            let exclusions = self.store.exclusions_at(path, &selected.launch_ref)?;
            let present = path.is_dir();
            if !present {
                // Both existing recovery checks must precede code reconstruction,
                // not discover unsupported coverage or bad native inputs after
                // creating W. This reorders the same check already in prepare.
                self.store
                    .validate_history_result_at(path, selected, &selected.launch_ref)?;
                self.store.preflight_runtime_evidence(path, selected)?;
                self.store
                    .preflight_project_runtime_evidence(&self.repository, head, selected)?;
            }
            if present {
                // Other entries still hold the previous publication after one
                // business entry advances code. Validate that recorded view, not
                // its historical node input or the not-yet-installed new result.
                // A retried descriptor may already hold `head`. No other live
                // head or unrecorded project mutation is accepted.
                let current = workspace::git(path, &["rev-parse", "HEAD"])?;
                let expected = if current == selected.code_ref
                    || self.previous_code_ref.as_deref() == Some(current.as_str())
                {
                    current.as_str()
                } else {
                    head
                };
                crate::workspace_view::verify_result_scoped(
                    path,
                    &self.repository,
                    expected,
                    &exclusions,
                )?;
                self.store.verify_view(path, selected)?;
                if !workspace::repository_status(path, &exclusions)?.is_empty() {
                    return Err("Published code view changed outside its writer lease".into());
                }
            }
            let code = workspace::prepare_with_merger_expected_for_run_scoped(
                &self.repository,
                path,
                head,
                &[],
                head,
                Some(&self.run_id),
                &exclusions,
                true,
                || Err("Publication descriptor requires a clean composed code result".into()),
            )?;
            if !present {
                // Reconstruct a missing successful fixed view at its original path.
                self.store.prepare(
                    path,
                    selected,
                    &Uuid::new_v4().to_string(),
                    &code,
                    false,
                    true,
                )
                .map_err(workspace::PreparationError::into_message)?;
            }
            // Every independent entry delivers the same published project code;
            // only its environment/launch differs. Keep the publication head as
            // the code reference so the entries agree with `published_head`.
            let result = crate::environment::CompositeResult {
                code_ref: head.to_string(),
                ..selected.clone()
            };
            self.store.verify_view(path, &result)?;
            self.store
                .validate_launch(path, &self.store.load_launch(&result.launch_ref)?)?;
            entries.push(crate::environment::ResultEntry {
                name: name.clone(),
                workspace: path.to_string_lossy().into(),
                result,
            });
        }
        let first = entries.first().ok_or("Missing terminal result")?;
        let mut descriptor = self.store.descriptor(&self.run_id, &first.result)?;
        if self.independent {
            // HOME differences are not runtime incompatibility. Bound package
            // bytes still have to agree before an implicit entry is available.
            let launch = self.store.load_launch(&first.result.launch_ref)?;
            let mut equivalent = true;
            for entry in &entries {
                if entry.result.launch_ref != first.result.launch_ref {
                    let other = self.store.load_launch(&entry.result.launch_ref)?;
                    if !launch.same_business_launch(&other) {
                        equivalent = false;
                        continue; // Independent business bindings remain named entries.
                    }
                    // Runtime-file/root evidence was validated per entry above;
                    // its location alone must not introduce a new default-entry
                    // compatibility condition or publication gate.
                }
                if let Some(binding) = &launch.environment {
                    equivalent &= self.store.same_business_prefix_contents(
                        &first.result,
                        &entry.result,
                        &binding.prefix,
                    )?;
                }
            }
            descriptor.default_entry = equivalent.then(|| first.name.clone());
            descriptor.entries = entries;
        }
        Ok(descriptor)
    }
}
