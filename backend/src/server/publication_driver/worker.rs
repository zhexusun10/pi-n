//! A worker owns one publication attempt from capture through settlement.
//! Only an installed delivery can produce a completion transaction.
use super::*;
use crate::model::RunPhase;
use crate::runtime::{LiveDelivery, PublicationAttempt, PublicationCommit, PublicationJob};
use std::path::Path;

pub(in crate::server) struct PublicationTask {
    attempt: PublicationAttempt,
    config: ExecutionConfig,
    query: String,
    source: Option<crate::workspace::SourceBinding>,
    base: String,
    latest: String,
}

/// Live writer exclusions and environment evidence are selected together
/// immediately before checkout. Neither is rebuilt from a later graph.
struct Prepared<'a> {
    task: &'a PublicationTask,
    delivery: LiveDelivery<'a>,
    exclusions: Vec<String>,
    environment: Result<Option<PublicationJob>, String>,
}

struct Installed<'a> {
    delivery: LiveDelivery<'a>,
    head: String,
    descriptor: Option<crate::environment::ResultDescriptor>,
}

impl PublicationTask {
    pub(in crate::server) fn capture(runtime: &Runtime, run: &str) -> Result<Self, String> {
        let attempt = PublicationAttempt::capture(runtime, run)?;
        let state = &runtime.state;
        let latest = runtime.latest_source_head().to_owned();
        let base = if !state.mode.compile_view().base.is_empty() {
            state.mode.compile_view().base.clone()
        } else if !latest.is_empty() {
            latest.clone()
        } else {
            state.publication_base().to_owned()
        };
        Ok(Self {
            attempt,
            base,
            latest,
            source: runtime.source_binding(),
            config: state.effective_execution_config().ok_or("Missing config")?,
            query: merger_query(state),
        })
    }

    pub(in crate::server) fn start(&self) -> i64 {
        self.attempt.start
    }

    pub(in crate::server) fn publish(
        self,
        service: &Arc<Service>,
    ) -> Result<PublicationCommit, String> {
        let prepared = self.prepare(service)?;
        let owner = crate::process_control::publication_owner(&self.attempt.run);
        let installed = crate::process_control::with_owner(&owner, || prepared.install(service))?;
        // Stop may signal the Merger, not the bookkeeping for installed files.
        // Read immutable objects without holding the Run lock.
        let summary = self.summary(&installed.head)?;
        let mut runtime = service.runtime.lock().map_err(|e| e.to_string())?;
        let result = installed.delivery.commit(
            &mut runtime,
            installed.head,
            installed.descriptor,
            summary,
        )?;
        if matches!(result, PublicationCommit::Saved) {
            cleanup(
                service,
                runtime,
                Path::new(&self.attempt.publication.repository),
            );
        }
        Ok(result)
    }

    fn prepare(&self, service: &Service) -> Result<Prepared<'_>, String> {
        let (environment, exclusions) = {
            let runtime = service.runtime.lock().map_err(|e| e.to_string())?;
            self.attempt.check(&runtime)?;
            if runtime.source_binding() != self.source {
                return Err("Source binding changed before publication".into());
            }
            if let Some(layout) = runtime.publication_live_writer()? {
                return Err(format!("Cannot publish over a live writer: {layout}"));
            }
            (
                runtime.publication_environment_input(),
                runtime.exclusions()?,
            )
        };
        Ok(Prepared {
            task: self,
            delivery: self.attempt.open()?,
            exclusions,
            environment,
        })
    }

    fn summary(&self, head: &str) -> Result<crate::file_changes::FileChangeSummary, String> {
        let repository = Path::new(&self.attempt.publication.repository);
        let diff = |base: &str| {
            crate::file_changes::compute_git_changes(repository, base, Some(head), None, "")
        };
        // A plain folder may have reclaimed the original base. Never use a
        // source snapshot observed after this publication was dispatched.
        diff(&self.base).or_else(|| {
            if self.latest.is_empty() || self.latest == self.base { None } else { diff(&self.latest) }
        }).ok_or_else(|| "Files delivered. Could not read the publication diff. Retry publication to finish saving the change summary.".into())
    }
}

impl<'a> Prepared<'a> {
    fn install(self, service: &Service) -> Result<Installed<'a>, String> {
        let attempt = &self.task.attempt;
        let repository = Path::new(&attempt.publication.repository);
        let branch = self
            .task
            .source
            .as_ref()
            .ok_or("Missing original source binding")?
            .resolve(repository)?;
        let head = crate::graph_merge::merge_graph_scoped_at(
            repository,
            &attempt.publication.heads,
            &self.exclusions,
            self.delivery.workspace(),
            branch.as_deref(),
            |workspace| self.resolve(service, workspace),
        )
        .map_err(|error| {
            crate::server::annotate_concurrent_source_writer_error(repository, &attempt.run, error)
        })?;
        let descriptor = match self.environment {
            Ok(Some(job)) => {
                match job.validate().and_then(|_| job.descriptor(&head)) {
                    Ok(descriptor) => Some(descriptor),
                    Err(error) => {
                        eprintln!("[Pi^n] Result descriptor unavailable; publishing code without it: {error}");
                        None
                    }
                }
            }
            Ok(None) => None,
            Err(error) => {
                eprintln!(
                    "[Pi^n] Environment preflight unavailable; publishing code without it: {error}"
                );
                None
            }
        };
        Ok(Installed {
            delivery: self.delivery,
            head,
            descriptor,
        })
    }

    fn resolve(&self, service: &Service, workspace: &Path) -> Result<(), String> {
        let attempt = &self.task.attempt;
        // A pre-apply source change may require another composition. Give
        // each Merger its own attempt without refreshing the frozen prompt.
        let number = {
            let runtime = service.runtime.lock().map_err(|e| e.to_string())?;
            attempt.check(&runtime)?;
            runtime
                .state
                .mode.compile_view().mergers
                .iter()
                .filter(|m| m.is_publication_merger())
                .count()
                + 1
        };
        crate::graph_merge::MergerRequest {
            target: crate::model::MergerTarget::Publication,
            revision: 1,
            repository: workspace,
            query: &self.task.query,
            config: &self.task.config,
            root: &attempt.root,
            attempt: number,
            exclusions: &self.exclusions,
        }.resolve(|event| service.commit_worker(|runtime| {
            attempt.check(runtime)?;
            runtime.emit_inline_merger(event)
        }))
    }
}

/// Never reclaim evidence for an unconfirmed transaction. Plan retirement
/// under the commit lock, but prune snapshots and shadow objects outside it.
fn cleanup(service: &Arc<Service>, runtime: std::sync::MutexGuard<'_, Runtime>, repository: &Path) {
    if let Err(error) = runtime.defer_cleanup_worktrees() {
        eprintln!("Cannot retire completed run worktrees: {error}");
    }
    if runtime.batch_workspaces() && runtime.state.phase != RunPhase::Completed {
        if let Err(error) = runtime.retire_idle_workspace_slots() {
            eprintln!("Cannot retire idle batch workspace slots: {error}");
        }
    }
    let env_prune_plan = if runtime.state.phase == RunPhase::Completed {
        runtime.plan_stale_environment_snapshot_prune()
    } else {
        None
    };
    drop(runtime);
    RunLifecycle::prune_snapshots(env_prune_plan);
    reclaim_source_snapshot(service, repository);
}
