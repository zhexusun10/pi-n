//! One SQLite start defines both the worker's authority and recovery evidence.
//! A local failure before the event transaction can be explicitly retried;
//! a lost acknowledgement must leave the installed delivery for verification.
use super::*;

/// A handoff belongs to one data directory, Run and PublicationStarted
/// sequence. Its immutable inputs cannot be paired with another worker.
pub(crate) struct PublicationAttempt {
    pub(crate) root: PathBuf,
    pub(crate) run: String,
    pub(crate) start: i64,
    pub(crate) publication: Publication,
}

impl PublicationAttempt {
    pub(crate) fn capture(runtime: &Runtime, run: &str) -> Result<Self, String> {
        let publication = runtime
            .state
            .mode.compile_view().publication
            .as_ref()
            .ok_or("Missing publication state")?;
        let start = runtime.authorize_publication(run, publication)?;
        Ok(Self {
            root: runtime.root.clone(),
            run: run.to_owned(),
            start,
            publication: publication.clone(),
        })
    }

    pub(crate) fn check(&self, runtime: &Runtime) -> Result<(), String> {
        if self.root != runtime.root
            || runtime.authorize_publication(&self.run, &self.publication)? != self.start
        {
            return Err("Stale publication worker cannot complete another receipt".into());
        }
        Ok(())
    }

    pub(super) fn delivery(&self) -> Result<crate::graph_merge::RunDelivery<'_>, String> {
        crate::graph_merge::RunDelivery::new(&self.root, &self.run, self.start, &self.publication)
    }

    pub(crate) fn open(&self) -> Result<LiveDelivery<'_>, String> {
        Ok(LiveDelivery {
            attempt: self,
            journal: self.delivery()?,
        })
    }
}

#[derive(Debug)]
pub(crate) enum PublicationCommit {
    Saved,
    Pending(String),
}

impl Runtime {
    /// Verify the Run's binding before live installation, retry or cold
    /// verification. A matching event is not by itself a project binding.
    pub(super) fn validate_publication_target(
        &self,
        publication: &Publication,
    ) -> Result<(), String> {
        if self.is_serial()
            || self.state.mode.compile_view().config.as_ref().is_none_or(|config| {
                !crate::path_identity::same_repository_binding(
                    &config.repository,
                    &publication.repository,
                )
            })
        {
            return Err("Missing original publication target".into());
        }
        if self
            .state
            .mode.compile_view().batch_handoff
            .as_ref()
            .is_some_and(|handoff| !handoff.recovery_execution_ids.is_empty())
        {
            return Err("Unsupported batch recovery handoff format".into());
        }
        Ok(())
    }

    fn authorize_publication(&self, run: &str, publication: &Publication) -> Result<i64, String> {
        let start = self.publication_start(run, publication)?;
        self.validate_publication_target(publication)?;
        if let Some(reason) = self.publication_verification() {
            return Err(reason.to_owned());
        }
        Ok(start)
    }

    /// A DAG handoff owns only its pinned inputs. Disjoint private
    /// workers can still be draining when the source writer starts.
    pub(crate) fn publication_ready(&self, peers_running: bool) -> bool {
        self.state.phase == RunPhase::Publishing
            && self.publication_verification().is_none()
            && (!peers_running || self.state.is_compile())
    }

    /// An error, like success, belongs to a single durable handoff. A
    /// retry can already own the same Run, repository and set of heads.
    pub(crate) fn fail_publication_attempt(
        &mut self,
        run: &str,
        start: i64,
        error: String,
    ) -> Result<(), String> {
        if self.state.run_id != run
            || !self.state.phase.publishing()
            || self.publication_verification().is_some()
        {
            return Ok(());
        }
        let publication = self
            .state
            .mode.compile_view().publication
            .as_ref()
            .ok_or("Missing publication state")?;
        if self.publication_start(run, publication)? != start {
            return Ok(());
        }
        self.emit(EventKind::PublicationFailed { error })
    }

    /// A continuation selected before a retry must not borrow the new
    /// attempt, even when it ends at the same heads and status.
    pub(crate) fn publication_transition(&self) -> Option<&Event> {
        self
            .state
            .events
            .iter()
            .rev()
            .find(|event| {
                matches!(
                    event.kind,
                    EventKind::PublicationStarted { .. }
                        | EventKind::PublicationCompleted { .. }
                        | EventKind::PublicationFailed { .. }
                )
            })
    }

    /// The scheduler freezes the exact inputs before launching the worker.
    /// A later attempt can reuse the same heads, but not this completion.
    fn publication_start(
        &self,
        run: &str,
        publication: &crate::model::Publication,
    ) -> Result<i64, String> {
        let start = self.publication_transition().ok_or("Missing publication start")?;
        if self.state.run_id != run
            || !self.state.phase.publishing()
            || start.sequence <= 0
            || start.timestamp != publication.started_at
            || publication.heads.is_empty()
            || !matches!(&start.kind, EventKind::PublicationStarted { repository, heads }
                if heads == &publication.heads && repository == &publication.repository)
            || self.state.mode.compile_view().publication.as_ref().is_none_or(|current| {
                current.heads != publication.heads
                    || current.repository != publication.repository
                    || current.started_at != start.timestamp
            })
        {
            return Err("Stale publication worker cannot complete another receipt".into());
        }
        Ok(start.sequence)
    }

    /// Installation is durable but the event transaction may or may not
    /// have won. Do not let another driver infer permission from Publishing.
    pub(crate) fn publication_verification(&self) -> Option<&str> {
        if self.state.is_direct() { return None; }
        let (pending, reason) = self.unconfirmed_publication.as_ref()?;
        let publication = self.state.mode.compile_view().publication.as_ref()?;
        (self.publication_start(&self.state.run_id, publication).ok() == Some(*pending))
            .then_some(reason.as_str())
    }
}

/// A live installer and its completion marker must refer to the same
/// journal. Cold verification has no access to the live commit path.
pub(crate) struct LiveDelivery<'a> {
    attempt: &'a PublicationAttempt,
    journal: crate::graph_merge::RunDelivery<'a>,
}

impl LiveDelivery<'_> {
    pub(crate) fn workspace(&self) -> &Path {
        &self.journal.path
    }

    pub(crate) fn commit(
        self,
        runtime: &mut Runtime,
        head: String,
        descriptor: Option<crate::environment::ResultDescriptor>,
        summary: crate::file_changes::FileChangeSummary,
    ) -> Result<PublicationCommit, String> {
        self.attempt.check(runtime)?;
        let run = &self.attempt.run;
        let installation = self.journal.installation(&head)?;
        if let Some(descriptor) = &descriptor {
            descriptor.validate_format()?;
            if descriptor.run_id != *run
                || descriptor.result.code_ref != head
                || descriptor
                    .entries
                    .iter()
                    .any(|entry| entry.result.code_ref != head)
            {
                return Err("Result descriptor does not belong to this publication".into());
            }
        }
        eprintln!(
            "[Pi^n] [Publication] Files installed for Run {run}; result {} awaits event commit",
            head
        );
        // A failed summary is still explicitly retryable using the installed
        // journal. Don't mark it ready for cold recovery before the save.
        crate::file_changes::persist_publication_changes(&self.attempt.root, run, summary)
            .map_err(|error| format!("Files delivered. Could not save the publication change summary. Retry publication after resolving the storage error: {error}"))?;
        let mut events = Vec::new();
        if let Some(descriptor) = descriptor {
            events.push(EventKind::ResultPublished { descriptor });
        } else {
            // Git evidence alone cannot authorize native launch metadata.
            installation.ready()?;
        }
        events.push(EventKind::PublicationCompleted { head });
        match runtime.emit_outputs(events) {
            Ok(()) => Ok(PublicationCommit::Saved),
            Err(error) => {
                let reason = format!("Run {run}: files installed; publication commit unknown. Restart to verify: {error}");
                runtime.unconfirmed_publication = Some((self.attempt.start, reason.clone()));
                runtime.changes.notify();
                Ok(PublicationCommit::Pending(reason))
            }
        }
    }
}
