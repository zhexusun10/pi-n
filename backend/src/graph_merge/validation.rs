use crate::{
    engine::{run_pi_scoped, ExecutionInput, PiRequest},
    model::{EventKind, ExecutionFailure, FailureKind},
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

#[cfg(not(feature = "fixture"))]
fn merger_cursor(request: &PiRequest<'_>) -> Result<u64, String> {
    let session = request.session_id.ok_or("Missing Merger session")?;
    match crate::session_branch::find_session_file(request.session_dir, session)? {
        Some((_, mut reader, _)) => crate::session_branch::body_bytes(&mut reader),
        None => Ok(0),
    }
}

// Borrow the reservation published with MergerStarted across all repair turns,
// including the gap between a continuation's admission and its first launch.
pub(super) fn run_validated_merger(
    operation: &OperationControl,
    request: PiRequest<'_>,
    mut emit: impl FnMut(EventKind) -> Result<(), String>,
    mut validate: impl FnMut() -> Result<(), ResolutionError>,
) -> Result<(), ExecutionFailure> {
    let ExecutionInput::Text { text: initial, literal_slash } = request.task else {
        return Err("Invalid Merger opening".into());
    };
    let execution = request.binding.execution_id.as_deref().or(request.session_id)
        .ok_or("Missing Merger identity")?;
    let mut repair = String::new();
    for turn in 0..=MAX_REPAIR_TURNS {
        process_control::check_current_owner_stop_typed()?;
        // A repair is a new turn, not a retry of the execution's opening.
        let turn_id = if turn == 0 { execution.to_owned() } else { uuid::Uuid::new_v4().to_string() };
        #[cfg(not(feature = "fixture"))]
        let cursor = merger_cursor(&request)?;
        #[cfg(feature = "fixture")]
        let cursor = 0;
        emit(EventKind::MergerInputBound {
            execution_id: execution.into(),
            turn_id: uuid::Uuid::parse_str(&turn_id).map_err(|_| "Invalid Merger turn identity")?,
            session_bytes: cursor,
        }).map_err(output_failure)?;
        let mut output = |text| emit(EventKind::Output { execution_id: execution.into(), text });
        let mut output_error = None;
        let result = run_pi_scoped(
            PiRequest {
                task: ExecutionInput::MergerTurn {
                    text: if turn == 0 { initial } else { repair.as_str() },
                    literal_slash: turn == 0 && literal_slash,
                    turn_id: &turn_id,
                },
                images: if turn == 0 { request.images } else { None },
                ..request.clone()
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
        #[cfg(not(feature = "fixture"))]
        {
            let session = request.session_id.ok_or("Missing Merger session")?;
            crate::session_branch::verify_merger_input(request.session_dir, session, &turn_id, cursor)?;
        }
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
