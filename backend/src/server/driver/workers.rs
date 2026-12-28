//! A driver owns only the threads it successfully started. Node slots,
//! private probes and the single publication are different resources.
//! Return every completion to the original driver's queue before waking it.
use super::*;
use crate::file_changes::ExecutionBaseline;
use crate::runtime::Job;
use publication_driver::PublicationCommit;
use std::{collections::BTreeMap, panic::{catch_unwind, AssertUnwindSafe}, path::Path};

pub(super) enum Completion {
    Node(String, NodeResult),
    Publication(Result<PublicationCommit, String>),
    Preflight(Result<Box<crate::runtime::PreflightResult>, String>),
}

#[derive(Default)]
pub(super) struct Flights {
    nodes: BTreeMap<String, Execution>,
    probes: usize,
    pub(super) publication: Option<i64>,
}

impl Flights {
    pub(super) fn idle(&self) -> bool {
        self.nodes.is_empty() && self.probes == 0 && self.publication.is_none()
    }

    pub(super) fn stop_nodes(&self, run: &str) {
        for execution in self.nodes.values() {
            let owner = crate::process_control::execution_owner(run, &execution.node, &execution.id);
            let _ = crate::process_control::stop_owner(&owner);
        }
    }
}

impl Driver<'_> {
    fn spawn(
        &self,
        name: &'static str,
        run: impl FnOnce(&Arc<Service>) -> Completion + Send + 'static,
    ) -> std::io::Result<()> {
        let service = self.service.clone();
        let tx = self.tx.clone();
        thread::Builder::new().name(name.into()).spawn(move || {
            let result = run(&service);
            let _ = tx.send(result);
            wake_driver(&service);
        }).map(|_| ())
    }

    pub(super) fn launch(&mut self, pass: DispatchPass, publication: Option<PublicationTask>) -> bool {
        let DispatchPass { jobs, mut baselines, next } = pass;
        let mut refill = matches!(next, DispatchNext::Refill);
        if let DispatchNext::Halt(error) = next {
            self.halt(error);
        }
        if self.halt.is_none() {
            if let Some(work) = self.preflight.take_background() {
                let spawned = self.spawn("pi-n-preflight", move |_| {
                    let result = catch_unwind(AssertUnwindSafe(|| Box::new(work.run_background())))
                        .map_err(|_| "Private workspace preflight panicked".to_owned());
                    Completion::Preflight(result)
                });
                match spawned {
                    Ok(()) => self.flights.probes += 1,
                    Err(error) => self.halt(format!("Cannot start private preflight: {error}")),
                }
            }
        }
        if self.halt.is_none() {
            if let Some(task) = publication {
                let root = self.root.clone();
                let owner = self.owner.to_owned();
                let start = task.start;
                let spawned = self.spawn("pi-n-publication", move |service| {
                    let result = catch_unwind(AssertUnwindSafe(||
                        publication_driver::publish_batch(service, &root, &owner, task)
                    )).unwrap_or_else(|_| Err("Publication worker panicked".into()));
                    Completion::Publication(result)
                });
                match spawned {
                    Ok(()) => {
                        self.flights.publication = Some(start);
                        // Rank disjoint private work against the live handoff.
                        refill = true;
                    }
                    Err(error) => self.halt(format!("Cannot start publication worker: {error}")),
                }
            }
        }

        // Never short-circuit this loop: every Started already owns a terminal.
        for job in jobs {
            let baseline = baselines.remove(&job.execution.id);
            let execution = job.execution.clone();
            let output = self.output.clone();
            let failure = self.failure.clone();
            let root = self.root.clone();
            eprintln!("[Pi^n] [Execution] Started node '{}' (id: {}, attempt: {})",
                execution.node, execution.id, execution.attempt);
            let spawned = self.spawn("pi-n-node", move |service| {
                let result = catch_unwind(AssertUnwindSafe(||
                    run_node(service, &root, &job, baseline, &output, &failure)
                )).unwrap_or_else(|_| Err("Execution worker panicked".into()));
                // Flush even a failed turn. Optional file evidence must not
                // strand the worker by unwinding past its completion.
                let result = output::flush(&output).and(result);
                let _ = catch_unwind(|| {
                    crate::file_changes::prepare_terminal_snapshot(&job.run_id, &job.execution);
                });
                Completion::Node(job.execution.id, result)
            });
            match spawned {
                Ok(()) => {
                    self.flights.nodes.insert(execution.id.clone(), execution);
                }
                Err(error) => {
                    let result = Err(format!("Cannot start node worker: {error}").into());
                    if let Err(error) = self.finish_node(&execution, result) { self.halt(error); }
                    refill = true;
                }
            }
        }
        refill
    }

    /// Commit one completion, then return to admission before consuming the
    /// next probe. A reviewer's Finished and feedback barrier remain atomic.
    pub(super) fn complete(&mut self, completion: Completion) -> Result<(), String> {
        match completion {
            Completion::Preflight(result) => {
                self.flights.probes = self.flights.probes.checked_sub(1).ok_or("Unexpected preflight completion")?;
                self.preflight.receive(*result?);
                Ok(())
            }
            Completion::Node(id, result) => {
                let execution = self.flights.nodes.remove(&id).ok_or("Unexpected node completion")?;
                self.finish_node(&execution, result)
            }
            Completion::Publication(result) => {
                let start = self.flights.publication.take().ok_or("Unexpected publication completion")?;
                match result {
                    Ok(PublicationCommit::Saved) => Ok(()),
                    Ok(PublicationCommit::Pending(error)) => {
                        // This outcome outranks unrelated failures during drain.
                        self.halt = Some(Halt::VerifyPublication(error));
                        Ok(())
                    }
                    Err(error) => {
                        eprintln!("[Pi^n] [Publication] Failed: {error}");
                        let mut runtime = self.service.runtime.lock().map_err(|e| e.to_string())?;
                        runtime.fail_publication_attempt(self.owner, start, error)
                    }
                }
            }
        }
    }

    fn finish_node(&self, execution: &Execution, result: NodeResult) -> Result<(), String> {
        let reclaim = self.service.commit_worker(|runtime| {
            if runtime.state.run_id != self.owner { return Err("Run changed before node completion".into()); }
            runtime.finish_deferring_slot_reclaim(execution, result).map(|(_, plan)| plan)
        })?;
        if let Some(plan) = reclaim {
            if let Err(error) = plan.execute() {
                eprintln!("Cannot reclaim retired node workspaces: {error}");
            }
        }
        Ok(())
    }
}

fn run_node(
    service: &Arc<Service>,
    root: &Path,
    job: &Job,
    baseline: Option<ExecutionBaseline>,
    output_tx: &crate::byte_channel::Sender<OutputMessage>,
    writer_health: &WriterFailure,
) -> NodeResult {
    let node_owner = crate::process_control::execution_owner(&job.run_id, &job.execution.node, &job.execution.id);
    crate::process_control::with_owner(&node_owner, || {
        crate::process_control::check_current_owner_stop_typed()?;
        if let Some(error) = writer_health.get() {
            return Err(error.clone());
        }
        if let Some(baseline) = baseline {
            baseline.capture(&job.run_id, &job.execution, &job.config.repository, Some(root));
            crate::process_control::check_current_owner_stop_typed()?;
        }
        let activity_key =
            format!("prepare-{}", job.execution.id);
        // Covers Git checkout, ordinary-file copying and
        // environment preparation until Prepared is emitted.
        let _prepare_activity = ActivityGuard::begin(
            &job.run_id,
            &activity_key,
            "workspace_prepare",
            &job.execution.node,
        );
        crate::runtime::perform_dispatched(
            job,
            root,
            |text| {
                if writer_health.get().is_none() {
                    let _ = output_tx.send(OutputMessage::Text {
                        execution_id: job.execution.id.clone(), text,
                    });
                }
            },
            |head| {
                crate::process_control::check_current_owner_stop_typed()?;
                clear_activity(&job.run_id, &activity_key);
                service
                    .runtime
                    .lock()
                    .map_err(|error| error.to_string())?
                    .emit(EventKind::Prepared {
                        execution_id: job.execution.id.clone(),
                        head,
                    })
                    .map_err(|message| ExecutionFailure::new(FailureKind::Persistence, message))?;
                // A completed copy releases its estimate; actual
                // allocation (e.g. CoW) can be much smaller. Do not
                // wait for the entire agent turn to refill slots.
                if !job.in_source() {
                    wake_driver(service);
                }
                Ok(())
            },
            |event| service.commit_worker(|runtime| runtime.emit(event)),
            #[cfg(not(feature = "fixture"))]
            || service.runtime.lock().map_err(|e| e.to_string())?
                .take_launch(job),
        )
    })
}
