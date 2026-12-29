//! A standalone Merger holds its own cancellation reservation. Output
//! streams immediately, but only the owner can publish its one terminal.
use super::*;
use crate::graph_merge::{MergerContinuation, MergerResult};
use crate::process_control::{self, OperationControl};

pub(super) struct MergerWorker {
    pub owner: String,
    pub reservation: OperationControl,
    pub previous: Execution,
    pub execution: Execution,
    pub input: Input,
    pub config: ExecutionConfig,
    pub session_dir: PathBuf,
    pub exclusions: Vec<String>,
}

impl MergerWorker {
    pub(super) fn launch(self, service: &Arc<Service>) -> ApiResult<()> {
        let run = self.input.run_id.clone();
        let id = self.execution.id.clone();
        let target = service.clone();
        let spawned = thread::Builder::new()
            .name("pi-n-merger".into())
            .spawn(move || {
                let result = process_control::with_owner(&self.owner, || {
                    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.run(&target)))
                        .unwrap_or_else(|_| Err("Merger continuation worker panicked".into()))
                });
                // The private Git view has closed. Keep Stop addressable until
                // the Run lock protects the transition out of running.
                finish(&target, &self.input.run_id, &self.execution.id, result);
            });
        if let Err(error) = spawned {
            let message = format!("Cannot start merger worker: {error}");
            finish(
                service,
                &run,
                &id,
                Err(ExecutionFailure::new(
                    FailureKind::SessionStart,
                    message.clone(),
                )),
            );
            return Err(ApiError::internal(message));
        }
        Ok(())
    }

    fn run(&self, service: &Service) -> MergerResult {
        MergerContinuation {
            previous: &self.previous,
            execution: &self.execution,
            instruction: crate::engine::ExecutionInput::Text {
                text: &self.input.instruction,
                literal_slash: self.input.identity.literal_slash,
            },
            images: self.input.images.as_deref(),
            config: &self.config,
            session_dir: &self.session_dir,
            run_id: Some(&self.input.run_id),
            exclusions: &self.exclusions,
        }
        .run(&self.reservation, |event| {
            service.commit_worker(|runtime| {
                if runtime.state.run_id != self.input.run_id {
                    return Err("Run changed during merger continuation".into());
                }
                runtime.emit(event)
            })
        })
    }
}

fn finish(service: &Arc<Service>, run: &str, id: &str, result: MergerResult) {
    let Ok(mut runtime) = service.runtime.lock() else {
        return;
    };
    if runtime.state.run_id != run
        || !runtime
            .state
            .mode.compile_view().mergers
            .iter()
            .any(|m| m.id == id && m.status == "running")
    {
        return;
    }
    let (committed, save) = runtime.defer_sidecar(|runtime| runtime.finish_merger(id, result));
    match committed {
        Err(error) => {
            drop(runtime);
            eprintln!("[Pi^n] [Merger] Cannot persist continuation result: {error}");
        }
        Ok(_) => drive_locked(service, runtime),
    }
    if let Err(error) = save.flush() {
        eprintln!("[Pi^n] Cannot persist file-change summary: {error}");
    }
}
