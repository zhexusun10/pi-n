//! The Prepared receipt precedes all transcript work. Acquire the unique
//! launch only after the current writer and feedback cursor are confirmed.
use super::{engine, feedback_continuation, Answer, ExecutionFailure, Prepared};
use std::path::Path;

/// This module alone constructs a launchable turn, after the final writer check.
pub(super) struct BoundTurn<'a>(Prepared<'a>);

impl<'a> Prepared<'a> {
    pub(super) fn bind_writer(self) -> Result<BoundTurn<'a>, ExecutionFailure> {
        let job = self.work.job;
        let root = self.work.root;
        let path = self.work.path;
        if let Some(source) = job.fork_source() {
            let source_dir = crate::session_branch::files::node_directory(root, &source.id)?;
            // Synthetic agents can omit Pi history, never substitute damaged evidence.
            let synthetic = cfg!(feature = "fixture") && !job.history_edit && job.writer_seal.is_none()
                && crate::session_branch::find_session_path(&source_dir, &source.session_id)?.is_none();
            if !synthetic {
                let access = crate::process_control::session_access(&job.execution.session_id)?;
                let _gate = access.lock().map_err(|error| error.to_string())?;
                crate::process_control::check_current_owner_stop()?;
                crate::session_branch::fork_session_checked(
                    &source_dir,
                    &source.session_id,
                    Path::new(&source.worktree),
                    &crate::session_branch::files::node_directory(root, &job.execution.id)?,
                    &job.execution.session_id,
                    path,
                    job.writer_seal.as_ref(),
                )?;
            }
        } else if let Some(seal) = &job.writer_seal {
            // Preparation may be long. Recheck the admitted writer before
            // handing the replacement or replay to Pi, even for synthetic agents.
            let owner = job.session_origin().ok_or("Missing pinned Pi session")?;
            crate::session_branch::verify_edited_session(
                &crate::session_branch::files::node_directory(root, owner)?,
                &job.execution.session_id,
                path,
                seal,
            )?;
        } else if job.recovers_initial() {
            // Preparation can race the appearance of history in a previously
            // empty slot. Never deliver a fresh opening to that conversation.
            let owner = job.session_origin().unwrap_or(&job.execution.id);
            let dir = crate::session_branch::files::node_directory(root, owner)?;
            if crate::session_branch::find_session_path(&dir, &job.execution.session_id)?.is_some() {
                return Err("Pi session appeared during initial recovery".into());
            }
        }
        // Capture the exact pre-input session boundary after forking and before
        // launch, which can fail without delivering the turn.
        feedback_continuation::record_feedback_input(root, job)?;
        Ok(BoundTurn(self))
    }
}

impl<'a> BoundTurn<'a> {
    pub(super) fn run(
        self,
        on_output: &mut impl FnMut(String),
        #[cfg(not(feature = "fixture"))]
        take_launch: impl FnOnce() -> Result<engine::LaunchBinding, ExecutionFailure>,
    ) -> Result<Answer<'a>, ExecutionFailure> {
        let Self(prepared) = self;
        let job = prepared.work.job;
        let root = prepared.work.root;
        let mut execution_view = job.execution.clone();
        execution_view.input = prepared.environment.as_ref().map(|env| env.input.clone());
        let task = job.execution_input();
        let output = engine::execute_bound(
            &job.run_id,
            &job.config,
            &execution_view,
            task,
            job.feedback_source,
            job.agent_kind(),
            job.isolated_workspaces_enabled,
            job.session_origin(),
            job.recovers_initial(),
            job.images.as_deref(),
            root,
            &mut *on_output,
            #[cfg(not(feature = "fixture"))] job.requires_launch().then(take_launch).transpose()?,
        )?;
        // A malformed verdict is a protocol error, not a node failure: push a
        // bounded repair turn into this node's own session and let it restate the
        // verdict before completion is committed. Exhausted repairs still fail
        // closed with the protocol error inside finish.
        let output = if job.feedback_source {
            engine::repair_feedback_verdict(
                &job.run_id,
                &job.config,
                &execution_view,
                job.agent_kind(),
                job.isolated_workspaces_enabled,
                output,
                job.session_origin(),
                root,
                &mut *on_output,
            )?
        } else {
            output
        };
        Ok(Answer { prepared, output })
    }
}
