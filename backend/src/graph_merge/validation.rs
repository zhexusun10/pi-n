use crate::{
    engine::{run_pi_scoped, PiRequest},
    model::{ExecutionFailure, FailureKind},
    process_control::{self, OperationControl},
};
use std::fmt;

// Additional model turns, not new executions. Bound repeated unsuccessful
// repairs without turning provider, storage or cancellation errors into prompts.
const MAX_REPAIR_TURNS: usize = 3;

#[derive(Debug)]
pub(crate) enum ResolutionError {
    Repair(String),
    Fatal(ExecutionFailure),
}

impl From<String> for ResolutionError {
    fn from(error: String) -> Self {
        Self::Fatal(error.into())
    }
}

impl From<&str> for ResolutionError {
    fn from(error: &str) -> Self {
        Self::Fatal(error.into())
    }
}

impl fmt::Display for ResolutionError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Repair(error) => formatter.write_str(error),
            Self::Fatal(error) => formatter.write_str(error.as_str()),
        }
    }
}

pub(super) fn output_failure(error: String) -> ExecutionFailure {
    ExecutionFailure::new(FailureKind::Persistence, format!("Cannot persist merger output: {error}"))
}

// Borrow the reservation published with MergerStarted across all repair turns,
// including the gap between a continuation's admission and its first launch.
pub(super) fn run_validated_merger(
    operation: &OperationControl,
    request: PiRequest<'_>,
    mut output: impl FnMut(String) -> Result<(), String>,
    mut validate: impl FnMut() -> Result<(), ResolutionError>,
) -> Result<(), ExecutionFailure> {
    let mut repair = String::new();
    for turn in 0..=MAX_REPAIR_TURNS {
        process_control::check_current_owner_stop_typed()?;
        let mut output_error = None;
        let result = run_pi_scoped(
            PiRequest {
                role: request.role,
                config: request.config,
                cwd: request.cwd,
                task: if turn == 0 { request.task } else { repair.as_str().into() },
                session_dir: request.session_dir,
                extension: request.extension,
                tools: request.tools,
                session_id: request.session_id,
                extra_args: request.extra_args.clone(),
                environment: request.environment.clone(),
                system_prompt: request.system_prompt,
                images: if turn == 0 { request.images } else { None },
            },
            |text| {
                if let Err(error) = output(text) {
                    output_error.get_or_insert(error);
                }
            },
            None,
            Some(operation),
        );
        // Lost output invalidates recovery even if Stop killed Pi. Never
        // reclassify a provider or validator failure from a later flag read.
        if let Some(error) = output_error {
            return Err(output_failure(error));
        }
        result?;
        process_control::check_current_owner_stop_typed()?;
        match validate() {
            Ok(()) => return process_control::check_current_owner_stop_typed(),
            Err(ResolutionError::Fatal(error)) => return Err(error),
            Err(ResolutionError::Repair(error)) => {
                if turn == MAX_REPAIR_TURNS {
                    return Err(ExecutionFailure::new(FailureKind::WorkspaceConflict, format!(
                        "Merger validation still failed after {MAX_REPAIR_TURNS} repair turns: {error}"
                    )));
                }
                repair = format!(
                    "Merge validation failed:\n\n{error}\n\nFix the remaining issue."
                );
                output(format!(
                    "\nMerger validation failed; requesting repair {}/{MAX_REPAIR_TURNS}: {error}\n",
                    turn + 1
                ))
                .map_err(output_failure)?;
            }
        }
    }
    unreachable!("the final validation either succeeds or returns its error")
}

// Attempt both sinks independently. A failed session-file write must not
// suppress the durable event-log copy (nor hide either persistence error).
pub(super) fn persist_output(
    log: &mut impl std::io::Write,
    text: String,
    emit: impl FnOnce(String) -> Result<(), String>,
) -> Result<(), String> {
    let file = log
        .write_all(text.as_bytes())
        .map_err(|error| error.to_string());
    let event = emit(text);
    match (file, event) {
        (Err(file), Err(event)) => Err(format!("Session log: {file}; event log: {event}")),
        (file, event) => file.and(event),
    }
}

#[cfg(all(test, feature = "fixture"))]
#[path = "validation_tests.rs"]
mod tests;
