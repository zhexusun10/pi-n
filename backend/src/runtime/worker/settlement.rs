//! Verify and seal the exact checkout handed to Pi. A model response alone
//! is not a completed node: discovery and sealing can still reject the result.
use super::{completion::NodeCompletion, trace_enabled, workspace, Answer, NodeResult, Prepared, Work};

impl Answer<'_> {
    pub(super) fn settle(self, on_output: &mut impl FnMut(String)) -> NodeResult {
        let Prepared { work, before, mut exclusions, environment } = self.prepared;
        let Work { job, path, repository, root } = work;
        let source_tree = job.in_source();
        let settlement_started = std::time::Instant::now();
        let mut completion = NodeCompletion::new(
            &job.run_id,
            &job.execution.id,
            &job.execution.node,
            &mut *on_output,
        );
        completion.run("verify", || {
            if !source_tree {
                workspace::verify_prepared_ancestor(path, &before)?;
                // The agent may have staged a managed scope itself. Untrack it
                // without changing the live files before recording the result.
                workspace::unstage_scoped(path, &exclusions)?;
            }
            Ok(())
        })?;
        let discovered = completion.run("discovery", || {
            let Some(env) = &environment else { return Ok(None) };
            let origin = job.session_origin().unwrap_or(&job.execution.id);
            let live = env.store.discover(path, &env.input, &root.join("sessions").join(origin))?;
            exclusions.extend(env.store.exclusions_at(path, live.launch_ref())?);
            Ok(Some((&env.store, live)))
        })?;
        let head = completion.run("snapshot", || {
            if let Some(config) = &job.config.environment {
                config.check_tracked(path)?;
            }
            if source_tree {
                // Source execution never creates Git snapshots.
                Ok(String::new())
            } else if environment.is_some() {
                workspace::snapshot_node_scoped(
                    path,
                    repository,
                    &job.execution.node,
                    Some(&job.run_id),
                    &exclusions,
                )
            } else {
                workspace::snapshot_node_for_run(
                    path,
                    repository,
                    &job.execution.node,
                    Some(&job.run_id),
                )
            }
        })?;
        completion.run("file_changes", || {
            if !head.is_empty() && !before.is_empty() {
                crate::file_changes::record_git_commit_changes(
                    &job.run_id,
                    &job.execution.id,
                    Some(&job.execution.actor()),
                    path,
                    repository,
                    &before,
                    &head,
                );
            }
            Ok(())
        })?;
        completion.run("environment", || {
            if let Some((store, input)) = discovered {
                store.prove_accelerator(repository, path, &input)?;
                store.seal(path, input, &head)?;
            }
            Ok(())
        })?;
        if let Some(record) = workspace::commit_summary_record(path, &before, &head) {
            on_output(record);
        }
        if trace_enabled() {
            eprintln!("[Pi^n] [Worker] execution={} worker_settlement_ms={}",
                job.execution.id, settlement_started.elapsed().as_millis());
        }
        Ok((head, self.output))
    }
}
