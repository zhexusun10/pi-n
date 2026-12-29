//! One coordinator owns the Run's worker completions, including while a
//! failed admission drains its committed prefix. Runtime selects work and
//! validates durable transitions; no thread is started under the Run lock.
use super::*;
use crate::runtime::{BatchPreflight, DispatchNext, DispatchPass, NodeResult};
use crate::model::RunPhase;
use std::sync::mpsc;
use publication_driver::PublicationTask;

mod output;
mod workers;
mod settlement;
#[cfg(test)]
mod tests;
#[cfg(all(test, feature = "fixture"))]
use crate::scheduler::DispatchMode;
use output::WriterFailure;
pub(super) use output::OutputMessage;
#[cfg(test)]
pub(super) use output::{output_channel, persist_outputs};
use workers::{Completion, Flights};

/// A Planner edit can release slots even if all live workers are long-running.
pub(super) fn wake_driver(service: &Service) {
    if let Ok(mut generation) = service.drive_signal.0.lock() {
        *generation += 1;
        service.drive_signal.1.notify_one();
    }
}

/// A Planner can finish without scheduling (pause, refusal, unwind). The
/// planning bit is the predicate, not a request to run another batch. Pair
/// notification with the wait mutex without incrementing the work generation.
pub(super) fn planner_released(service: &Service) {
    let _guard = service.drive_signal.0.lock().unwrap_or_else(|e| e.into_inner());
    service.drive_signal.1.notify_one();
}

#[cfg(all(test, feature = "fixture"))]
pub(super) fn drive(service: Arc<Service>) {
    if let Ok(runtime) = service.runtime.lock() {
        drive_locked(&service, runtime);
    }
}

/// Reserve the driver before releasing the same identity fence used to decide
/// on scheduling. Starting the threads and notifying an existing driver are
/// both done outside the projection mutex.
pub(super) fn drive_locked(service: &Arc<Service>, runtime: std::sync::MutexGuard<'_, Runtime>) {
    // A later control can request another driver after the original worker
    // drained. It cannot authorize another checkout for an uncertain commit.
    if runtime.publication_verification().is_some() {
        return;
    }
    if service.driving.swap(true, Ordering::SeqCst) {
        drop(runtime);
        wake_driver(service);
        return;
    }
    runtime.changes.notify();
    let run_id = runtime.state.run_id.clone();
    let root = runtime.root.clone();
    drop(runtime);
    let target = service.clone();
    let owner = run_id.clone();
    if let Err(error) = thread::Builder::new().name("pi-n-drive".into()).spawn(move || {
        run(&target, &owner, root);
    }) {
        startup_failed(service, &run_id, &format!("Cannot start Run driver: {error}"));
    }
}

fn startup_failed(service: &Arc<Service>, owner: &str, error: &str) {
    eprintln!("{error}");
    if let Ok(mut runtime) = service.runtime.lock() {
        if runtime.state.run_id == owner {
            let _ = runtime.emit(EventKind::Paused { paused: true });
        }
    }
    RunLifecycle::driver_finished(service, owner, false);
}

fn run(service: &Arc<Service>, owner: &str, root: PathBuf) {
    let failure = WriterFailure::default();
    let (output, writer) = match output::start(service.clone(), failure.clone()) {
        Ok(writer) => writer,
        Err(error) => {
            startup_failed(service, owner, &format!("Cannot start output writer: {error}"));
            return;
        }
    };
    let result = Driver::new(service, owner, root, output, failure.clone()).drive();
    // The consumed Driver dropped its output sender, after all worker flushes.
    let joined = writer.join().is_ok();
    if !joined { eprintln!("Output writer panicked"); }
    settlement::finish(service, owner, result, joined && failure.get().is_none());
}

enum Halt {
    Fault(String),
    /// Files are already installed. No failure event, retry or fresh dispatch
    /// may supersede an uncertain publication transaction.
    VerifyPublication(String),
}

impl From<String> for Halt {
    fn from(message: String) -> Self { Self::Fault(message) }
}

struct Driver<'a> {
    service: &'a Arc<Service>,
    owner: &'a str,
    root: PathBuf,
    output: crate::byte_channel::Sender<OutputMessage>,
    failure: WriterFailure,
    tx: mpsc::Sender<Completion>,
    rx: mpsc::Receiver<Completion>,
    flights: Flights,
    halt: Option<Halt>,
}

#[derive(Default)]
struct Pass {
    dispatch: DispatchPass,
    publication: Option<PublicationTask>,
    planning: bool,
}

impl<'a> Driver<'a> {
    fn new(
        service: &'a Arc<Service>, owner: &'a str, root: PathBuf,
        output: crate::byte_channel::Sender<OutputMessage>, failure: WriterFailure,
    ) -> Self {
        let (tx, rx) = mpsc::channel();
        Self {
            service, owner, root, output, failure, tx, rx,
            flights: Flights::default(), halt: None,
        }
    }

    fn halt(&mut self, error: String) {
        self.halt.get_or_insert(Halt::Fault(error));
    }

    fn drive(mut self) -> Result<(), Halt> {
        let mut writer_stopped = false;
        loop {
            let observed = *self.service.drive_signal.0.lock().map_err(|e| e.to_string())?;
            let Pass { dispatch, publication, planning } = self.collect();
            if !writer_stopped && self.failure.get().is_some() {
                writer_stopped = true;
                self.flights.stop_nodes(self.owner);
            }
            // A later error is a barrier to further admission, not to the
            // launches whose Started transactions already committed.
            let refill = self.launch(dispatch, publication);
            if self.flights.idle() {
                if let Some(reason) = self.halt.take() { return Err(reason); }
                if refill { continue; }
                if !planning {
                    if self.settle(observed)? { continue; }
                    return Ok(());
                }
            }
            if let Some(completion) = self.wait(observed, planning, refill && self.halt.is_none())? {
                if let Err(error) = self.complete(completion) {
                    self.halt(error);
                }
            }
        }
    }

    /// The writer publishes a fault under this same lock. Once a prefix
    /// exists, all subsequent failures must travel alongside it, not via ?.
    fn collect(&mut self) -> Pass {
        if self.halt.is_some() { return Pass::default(); }
        let waiting = std::time::Instant::now();
        let mut runtime = match self.service.runtime.lock() {
            Ok(runtime) => runtime,
            Err(error) => {
                self.halt(error.to_string());
                return Pass::default();
            }
        };
        let acquired = std::time::Instant::now();
        let dag = !runtime.state.is_direct();
        let planning = dag && self.service.planning.load(Ordering::SeqCst);
        if let Some(error) = self.failure.get() {
            self.halt(error.to_string());
        }
        if runtime.state.run_id != self.owner {
            self.halt("Run changed while driving execution".into());
        } else if let Some(reason) = runtime.publication_verification() {
            // A sibling may wake us before the publication receipt arrives.
            self.halt = Some(Halt::VerifyPublication(reason.to_owned()));
        }
        let pass = if self.halt.is_none() {
            runtime.driver_pass(planning, &mut self.flights.preflight)
        } else {
            DispatchPass::default()
        };
        let publication = if dag && self.halt.is_none()
            && !matches!(pass.next, DispatchNext::Halt(_))
            && self.flights.publication.is_none()
            && runtime.publication_ready(!self.flights.idle())
        {
            // A durable handoff can outlive the Planner that allowed it.
            match PublicationTask::capture(&runtime, self.owner) {
                Ok(task) => Some(task),
                Err(error) => { self.halt(error); None }
            }
        } else { None };
        drop(runtime);
        if crate::trace_enabled() {
            eprintln!("[Pi^n] [Dispatch] run={} lock_wait_us={} lock_hold_us={} jobs={}",
                self.owner, acquired.duration_since(waiting).as_micros(), acquired.elapsed().as_micros(), pass.jobs.len());
        }
        Pass { dispatch: pass, publication, planning }
    }

    /// Check the completion queue and wake predicates under one signal
    /// lock. Never acquire Runtime while holding it. A completion wins over
    /// a speculative refill, so a busy graph cannot starve worker commits.
    fn wait(&self, observed: u64, planning: bool, refill: bool) -> Result<Option<Completion>, String> {
        let (signal, ready) = &self.service.drive_signal;
        let mut generation = signal.lock().map_err(|e| e.to_string())?;
        loop {
            match self.rx.try_recv() {
                Ok(done) => return Ok(Some(done)),
                Err(mpsc::TryRecvError::Disconnected) => return Err("Execution channel closed".into()),
                Err(mpsc::TryRecvError::Empty) => {}
            }
            if refill || *generation != observed || (planning && !self.service.planning.load(Ordering::SeqCst)) {
                return Ok(None);
            }
            generation = ready.wait(generation).map_err(|e| e.to_string())?;
        }
    }
}
