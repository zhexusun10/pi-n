//! Compile checkout selection and private environment binding. Direct
//! dispatch has no dependency lineage or private workspace to restore.
use super::*;

impl Runtime {
    fn has_single_consumer(&self, node: &str) -> bool {
        self.state
            .mode.compile_view().graph
            .edges
            .iter()
            .filter(|edge| !edge.feedback && edge.from == node)
            .count()
            == 1
    }

    /// A preparation-only retry can fail before emitting Prepared. Look back
    /// through this session's unfinished attempts in the same physical slot,
    /// never across a completed result, edit, or feedback rebase.
    fn retained_input(
        &self,
        request: &Request<'_>,
        recovery: &Recovery<'_>,
    ) -> Option<Execution> {
        let previous = recovery.workspace_resume()?;
        let node = &self.state.nodes[&request.node.id];
        if request.target != DispatchTarget::Private
            || !matches!(previous.status.as_str(), "failed" | "resolved")
            || node.turn.edit_execution_id().is_some()
            || node
                .feedback_workspace
                .as_ref()
                .is_some_and(|input| input.additional_sources.is_empty())
            || Self::same_workspace_path(Path::new(&previous.worktree), request.repository)
        {
            return None;
        }
        // Index the evidence once, not once per interrupted attempt. A manual
        // resolution supplies the input head, not a publishable node result.
        let mut prepared = BTreeMap::new();
        for event in self.state.events.iter().rev() {
            match &event.kind {
                EventKind::WorkspaceResolved {
                    execution_id, head, ..
                } => {
                    prepared
                        .entry(execution_id)
                        .or_insert(None)
                        .get_or_insert(head);
                }
                EventKind::Prepared { execution_id, .. } => {
                    prepared.entry(execution_id).or_insert(None);
                }
                EventKind::Started { execution, .. }
                    if execution.id == previous.id
                        && prepared.contains_key(&previous.id)
                        && !self.state.superseded_execution_ids.contains(&previous.id) =>
                {
                    break
                }
                _ => {}
            }
        }
        let attempts = self.state.executions.iter().rev().filter(|e| {
            e.node == previous.node
                && e.session_id == previous.session_id
                && !self.state.superseded_execution_ids.contains(&e.id)
                && Self::same_workspace_path(Path::new(&e.worktree), Path::new(&previous.worktree))
        });
        for attempt in attempts.take_while(|e| matches!(e.status.as_str(), "failed" | "resolved")) {
            if let Some(resolved) = prepared.get(&attempt.id) {
                let mut retained = attempt.clone_without_output();
                if let Some(head) = resolved {
                    retained.before.clone_from(head);
                }
                return Some(retained);
            }
        }
        None
    }

    fn unstarted_slot(&self, previous: &Execution) -> bool {
        let path = Path::new(&previous.worktree);
        let missing = |path: &Path| {
            fs::symlink_metadata(path).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
        };
        self.state.execution_is_preparation_only(previous)
            && missing(path)
            && crate::workspace_state::root(path).is_ok_and(|state| missing(&state))
            && crate::workspace::private_git_dir(path).is_none()
    }

    pub(super) fn assign_dag_workspace<'a>(
        &'a self,
        request: &Request<'_>,
        recovery: &Recovery<'a>,
    ) -> Result<Option<(Location, Workspace<'a>)>, String> {
        let node = request.node;
        let state = &self.state.nodes[&node.id];
        let target = request.target;
        let resolved_repository = request.repository;
        let parent_names = &request.parents;
        let repaired_merger = recovery.repaired_merger;
        let previous = recovery.workspace_resume().filter(|previous| {
            // An edit before both Prepared and Pi creation changes the bound
            // opening, not a historical checkout. Compose normal sealed inputs
            // while keeping the failed attempt's session identity.
            target == DispatchTarget::Private
                && !(state.turn.edit_execution_id().is_some()
                    && matches!(recovery.input, InputPlan::RecoverInitial(_))
                    && previous.input.is_none()
                    && self.unstarted_slot(previous))
        });
        let retained = previous.is_some() && self.retained_private_continuation(&node.id).is_some();
        let fresh_path = || self.fresh_workspace_path(&node.id);
        let idle_or_fresh = || {
            let idle = match request.budget {
                Some(budget) => budget.idle_for(self, &node.id),
                None => self.idle_workspace_path(),
            };
            idle.map(|path| path.to_string_lossy().into())
                .unwrap_or_else(fresh_path)
        };
        let busy = |path: &Path| self.allocation_workspace_reserved(path, Some(&node.id));
        // A recorded owner can outlive the actual checkout. A missing
        // directory (even with external Git/state metadata) is no handoff.
        let live_slot = |execution: &Execution| {
            fs::symlink_metadata(&execution.worktree)
                .is_ok_and(|meta| meta.is_dir() && !crate::workspace_symlinks::is_link(&meta))
                && self
                    .state
                    .workspace_owner(execution)
                    .is_some_and(|owner| owner.id == execution.id)
        };
        // Resume in place only with live ownership. An unfinished writer
        // must instead prove its original path in perform(), even if missing.
        let previous_slot = previous.filter(|execution| {
            retained || (live_slot(execution) && !busy(Path::new(&execution.worktree)))
        });
        let input = if target != DispatchTarget::Private {
            WorkspaceInput::CurrentSource
        } else if let Some(previous) = previous {
            // A standalone edit branches the conversation, not the delivered
            // filesystem. Do not rewind even a not-yet-reclaimed checkout.
            let fresh_turn = state.pending_intent() == TurnIntent::Standalone
                && (state.turn.edit_execution_id().is_some() || previous_slot.is_none())
                && state
                    .head
                    .as_ref()
                    .is_none_or(|head| !self.state.mode.compile_view().published.needs_writeback(head));
            let from_source =
                Self::same_workspace_path(Path::new(&previous.worktree), resolved_repository);
            if !retained && (from_source || fresh_turn) {
                WorkspaceInput::CurrentSource
            } else {
                WorkspaceInput::Previous(previous)
            }
        } else {
            WorkspaceInput::Dependencies
        };
        let mut source_head = if target == DispatchTarget::Private {
            self.latest_source_head().to_owned()
        } else {
            String::new()
        };
        let mut before = match input {
            WorkspaceInput::CurrentSource => source_head.clone(),
            _ => self.private_input_head(state).unwrap_or(&source_head).to_owned(),
        };
        let preserved_workspace = self.retained_input(request, recovery);
        if let Some(previous) = &preserved_workspace {
            before = previous.before.clone();
            if retained {
                // A sibling handoff may advance the baseline. This writer
                // still owns its prepared inputs across retries.
                source_head = before.clone();
            }
        } else if let Some(merger) = &repaired_merger {
            if let Some(resolved_head) = merger.after.as_deref().filter(|head| !head.is_empty()) {
                before = resolved_head.to_string();
                if source_head.is_empty() {
                    source_head = self.state.publication_base().to_owned();
                }
            }
        }
        let mut inherit_workspace = false;
        let worktree = if target != DispatchTarget::Private {
            resolved_repository.to_string_lossy().into_owned()
        } else if let Some(merger) = &repaired_merger {
            merger.worktree.clone()
        } else if let WorkspaceInput::CurrentSource = input {
            fresh_path()
        } else if let WorkspaceInput::Previous(previous) = input {
            let path = Path::new(&previous.worktree);
            if previous_slot.is_some() {
                inherit_workspace = self.workspace_has_head(path, &before);
                previous.worktree.clone()
            } else {
                fresh_path()
            }
        } else if request.pipelined
            && (parent_names.len() != 1 || !self.private_pipeline_candidate(&node.id, parent_names))
        {
            // Fresh single-input tasks can use the exclusive parent handoff
            // below. Other pipeline tasks compose their parents' sealed commits.
            idle_or_fresh()
        } else {
            let parent_executions: Vec<_> = parent_names
                .iter()
                .filter_map(|parent| self.latest_node_execution(parent))
                .filter(|execution| {
                    !Self::same_workspace_path(Path::new(&execution.worktree), &resolved_repository)
                })
                .collect();
            // Only the live owner of a single-consumer slot can hand it to a child.
            if let Some(parent) = parent_executions.iter().find(|execution| {
                self.has_single_consumer(&execution.node)
                    && live_slot(execution)
                    && !self.workspace_reserved(Path::new(&execution.worktree), Some(&node.id))
            }) {
                let parent_head = self.state.nodes[&parent.node]
                    .head
                    .as_ref()
                    .or(parent.after.as_ref())
                    .unwrap_or(&source_head);
                inherit_workspace = parent_names.len() == 1
                    && self.workspace_has_head(Path::new(&parent.worktree), parent_head);
                parent.worktree.clone()
            } else {
                idle_or_fresh()
            }
        };
        if target != DispatchTarget::SharedSource
            && self.state.executions.iter().any(|execution| {
                execution.status == "running"
                    && Self::same_workspace_path(
                        Path::new(&execution.worktree),
                        Path::new(&worktree),
                    )
            })
        {
            return Ok(None);
        }
        // Validate ownership before recording environment selections or Started.
        // Workers recheck against the physical path in case aliases changed.
        let plan = WorkspacePlan::resolve(
            Path::new(&worktree),
            resolved_repository,
            target,
            preserved_workspace,
            inherit_workspace && state.turn.edit_execution_id().is_none(),
        )?;
        let copy_from_workspace = if matches!(plan, WorkspacePlan::Compose)
            && !Path::new(&worktree).is_dir()
        {
            if request.pipelined {
                None
            } else if parent_names.is_empty() || matches!(input, WorkspaceInput::CurrentSource) {
                Some(resolved_repository.to_string_lossy().into_owned())
            } else {
                parent_names
                    .iter()
                    .filter_map(|parent| self.latest_node_execution(parent))
                    .find(|execution| {
                        let path = Path::new(&execution.worktree);
                        (Self::same_workspace_path(path, resolved_repository)
                            || live_slot(execution))
                            && (!busy(path)
                                || parent_names.len() == 1
                                    && !self.has_single_consumer(&execution.node))
                    })
                    .map(|execution| execution.worktree.clone())
            }
        } else {
            None
        };
        Ok(Some((
            Location {
                worktree,
                before,
                // A handoff transfers the checkout, never the parent's
                // result ownership or the authority to advance its head.
                lineage: vec![node.id.clone()],
            },
            Workspace {
                input,
                plan,
                copy_from: copy_from_workspace,
                source_head,
            },
        )))
    }

    pub(super) fn select_environment(
        &self,
        request: &Request<'_>,
        execution: &Execution,
        workspace: &Workspace<'_>,
        node_environment: Option<crate::environment::Environments>,
    ) -> Result<EnvironmentPlan, ExecutionFailure> {
        let node = request.node;
        let config = request.config;
        let state = &self.state.nodes[&node.id];
        let parent_names = &request.parents;
        let workspace_resume = match workspace.input {
            WorkspaceInput::Previous(previous) => Some(previous),
            _ => None,
        };
        let resolved_repository = request.repository;
        // Editing the transcript is not permission to restore an old native
        // layout. Only a private history input can request that preflight.
        let restore_history = workspace_resume.is_some() && state.turn.edit_execution_id().is_some();
        // No environment binding can consume historical layout evidence in
        // source mode. Do not walk/re-resolve private E/L history there.
        let environment_previous = config.environment.as_ref().and_then(|_| {
            self.state
                .executions
                .iter()
                .rev()
                .filter(|previous| previous.status == "completed")
                .find(|previous| {
                    previous.result.as_ref().is_some_and(|result| {
                        result.layout.as_deref().is_some_and(|layout| {
                            Self::same_workspace_path(
                                Path::new(layout),
                                Path::new(&execution.worktree),
                            )
                        })
                    })
                })
                .and_then(|previous| {
                    self.state
                        .nodes
                        .get(&previous.node)
                        .and_then(|node| node.result.as_ref())
                        .filter(|result| {
                            result.layout.as_deref().is_some_and(|layout| {
                                Self::same_workspace_path(
                                    Path::new(layout),
                                    Path::new(&execution.worktree),
                                )
                            })
                        })
                        .or(previous.result.as_ref())
                })
                .cloned()
        });
        let mut environment_input = None;
        let mut environment_sources = Vec::new();
        let preserve_failed_environment = !restore_history
            && workspace_resume.is_some_and(|previous| {
                previous.status == "failed"
                    && Self::same_workspace_path(
                        Path::new(&previous.worktree),
                        Path::new(&execution.worktree),
                    )
                    && Path::new(&execution.worktree).is_dir()
            });
        if let Some(store) = node_environment {
            if !restore_history
                && workspace_resume.is_some_and(|previous| {
                    let path = Path::new(&previous.worktree);
                    previous.status == "failed"
                        && !Self::same_workspace_path(path, &resolved_repository)
                        && (!Self::same_workspace_path(path, Path::new(&execution.worktree))
                            || (!path.is_dir() && !self.unstarted_slot(previous)))
                })
            {
                return Err("Failed partial environment view is missing or cannot be reused; refusing to silently restore old input".into());
            }
            let selected = if let WorkspaceInput::CurrentSource = workspace.input {
                self.state
                    .mode.compile_view().environment_baseline
                    .clone()
                    .ok_or("Environment baseline is missing")?
            } else if let Some(previous) = workspace_resume {
                if restore_history {
                    // The reducer keeps an inherited writer's sealed after
                    // head. Pair it with that result, not the old input.
                    let inherited = matches!(self.state.pending_node_edit(&node.id),
                        Some(EventKind::ConversationEdited { writer_execution_id: Some(_), .. }));
                    if inherited && previous.after.is_some() {
                        previous.result.clone().ok_or("Edited writer's environment result is unavailable")?
                    } else {
                        previous.input.clone().ok_or("Historical environment input is unavailable")?
                    }
                } else if preserve_failed_environment {
                    previous
                        .input
                        .clone()
                        .map(Ok)
                        .unwrap_or_else(|| store.load_record_metadata(&previous.id, "selected"))?
                } else {
                    state
                        .result
                        .clone()
                        .or_else(|| previous.result.clone())
                        .or_else(|| previous.input.clone())
                        .map(Ok)
                        .unwrap_or_else(|| store.load_record_metadata(&previous.id, "selected"))?
                }
            } else if !parent_names.is_empty() {
                let inputs = parent_names
                    .iter()
                    // Shared-source parents are already in the new
                    // source baseline; they have no private E/L record.
                    .filter(|name| {
                        self.state.nodes[*name]
                            .head
                            .as_ref()
                            .is_some_and(|head| !head.is_empty())
                    })
                    .map(|name| {
                        Ok((
                            name.clone(),
                            self.state.nodes[name]
                                .result
                                .clone()
                                .ok_or("Parent composite result is missing")?,
                        ))
                    })
                    .collect::<Result<Vec<_>, String>>()?;
                environment_sources.extend(inputs.iter().map(|(_, input)| input.clone()));
                let baseline = self
                    .state
                    .mode.compile_view().environment_baseline
                    .as_ref()
                    .ok_or("Environment baseline is missing")?;
                store.select_for_workspace(
                    &node.id,
                    &inputs,
                    &execution.worktree,
                    baseline,
                    environment_previous.as_ref(),
                )?
            } else {
                self.state
                    .mode.compile_view().environment_baseline
                    .clone()
                    .ok_or("Environment was not explicitly initialized at approval")?
            };
            if self
                .state
                .mode.compile_view().environment_baseline
                .as_ref()
                .is_none_or(|baseline| baseline.domain != selected.domain)
            {
                return Err(
                    "Selected composite input differs from the frozen native domain".into(),
                );
            }
            let mut selected = selected;
            store.validate_result_metadata(&selected)?;
            if config
                .environment
                .as_ref()
                .is_some_and(|policy| policy.best_effort)
                && !preserve_failed_environment
                && !restore_history
                && store.requires_fixed_layout(&selected.launch_ref)?
                && selected.layout.as_ref().is_some_and(|path| {
                    !Self::same_workspace_path(Path::new(path), Path::new(&execution.worktree))
                })
            {
                environment_sources.push(selected.clone());
                selected = store.select_for_workspace(
                    &node.id,
                    &[(node.id.clone(), selected)],
                    &execution.worktree,
                    self.state
                        .mode.compile_view().environment_baseline
                        .as_ref()
                        .ok_or("Environment baseline is missing")?,
                    environment_previous.as_ref(),
                )?;
            }
            if store.requires_fixed_layout(&selected.launch_ref)?
                && selected.layout.as_ref().is_some_and(|path| {
                    !Self::same_workspace_path(Path::new(path), Path::new(&execution.worktree))
                })
            {
                return Err(ExecutionFailure::new(
                    FailureKind::WorkspaceConflict,
                    "Workspace composition blocked: fixed environment cannot move to another physical slot; no silent path repair/serialization",
                ));
            }
            store.record_selected(&execution.id, &execution.before, &selected)?;
            environment_input = Some(selected);
        }
        if config
            .environment
            .as_ref()
            .is_some_and(|policy| policy.best_effort)
        {
            // An idle slot may retain a custom managed prefix from an older
            // owner. Keep its exclusion/ownership evidence when resetting it.
            environment_sources.extend(
                self.state
                    .nodes
                    .values()
                    .filter_map(|state| state.result.as_ref())
                    .filter(|result| {
                        result.layout.as_deref().is_some_and(|layout| {
                            Self::same_workspace_path(
                                Path::new(layout),
                                Path::new(&execution.worktree),
                            )
                        })
                    })
                    .cloned(),
            );
        }
        if config
            .environment
            .as_ref()
            .is_some_and(|policy| policy.best_effort)
        {
            environment_sources.extend(environment_previous.iter().cloned());
        }
        let mut seen_environments = BTreeSet::new();
        environment_sources.retain(|source| {
            seen_environments.insert((source.environment_ref.clone(), source.launch_ref.clone()))
        });
        let previous_environment_launch = if restore_history {
            state
                .result
                .as_ref()
                .filter(|result| {
                    result.layout.as_deref().is_some_and(|layout| {
                        Self::same_workspace_path(Path::new(layout), Path::new(&execution.worktree))
                    })
                })
                .map(|result| result.launch_ref.clone())
        } else {
            None
        };
        Ok(EnvironmentPlan {
            selected: environment_input,
            sources: environment_sources,
            previous: environment_previous,
            previous_launch: previous_environment_launch,
            preserve_failed: preserve_failed_environment,
        })
    }
}
