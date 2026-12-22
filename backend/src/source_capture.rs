//! Coordination for readers of a changing project. Writers never wait for
//! readers. The driver owns lock order; the reader owns the actual Git work.
use crate::{keyed_gates::KeyedGates, process_control, source_error::SourceError};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

mod writers;
#[cfg(test)]
pub(crate) use writers::wait_for_source_writers_idle;
pub(crate) use writers::{wait_for_source_writers_with_budget, SourceWriter};

// Serialize initial capture with Planner edits and publication across Runs.
// Take this lock before the Run lock, never while holding it in the driver.
static SOURCE_LOCKS: KeyedGates<PathBuf> = KeyedGates::new();

pub(crate) fn source_lock(repository: &Path) -> Result<Arc<Mutex<()>>, String> {
    SOURCE_LOCKS.get(PathBuf::from(crate::path_identity::path_key(repository)))
}

pub(crate) const INITIAL_SOURCE_WRITE_WAIT: Duration = Duration::from_secs(4);

const BACKOFFS: [Duration; 4] = [
    Duration::from_millis(150),
    Duration::from_millis(300),
    Duration::from_millis(600),
    Duration::from_millis(1000),
];

/// One writer-wait budget spans all capture attempts and, for publication,
/// the later verification pass. Only the caller's read is repeatable.
pub(crate) fn capture<T>(
    repository: &Path,
    wait_budget: &mut Duration,
    mut read: impl FnMut() -> Result<T, SourceError>,
) -> Result<T, SourceError> {
    retry_capture(
        || {
            wait_for_source_writers_with_budget(repository, wait_budget)?;
            read()
        },
        &BACKOFFS,
    )
}

fn retry_capture<T>(
    mut read: impl FnMut() -> Result<T, SourceError>,
    backoffs: &[Duration],
) -> Result<T, SourceError> {
    let mut delays = backoffs.iter();
    loop {
        process_control::check_current_owner_stop()?;
        match read() {
            Ok(value) => return Ok(value),
            Err(error @ SourceError::Changed(_)) => match delays.next() {
                Some(delay) => process_control::sleep_interruptible(*delay)?,
                None => return Err(error),
            },
            Err(error) => return Err(error),
        }
    }
}

#[cfg(test)]
mod source_snapshot_retry_tests {
    use super::*;

    #[test]
    fn only_observed_changes_retry_regardless_of_message() {
        let mut attempts = 0;
        let result = retry_capture(
            || {
                attempts += 1;
                if attempts < 3 {
                    Err(SourceError::Changed("文件已变动".into()))
                } else {
                    Ok("deadbeef")
                }
            },
            &[Duration::ZERO; 2],
        );
        assert_eq!(result.unwrap(), "deadbeef");
        assert_eq!(attempts, 3);
    }

    #[test]
    fn diagnostics_and_lease_contention_never_authorize_recapture() {
        for error in [
            SourceError::from("Source changed while copying project Git"),
            SourceError::from(
                "unreadable path: Project changed while capturing SHA-256 bytes".to_owned(),
            ),
            SourceError::LeaseBusy("busy".into()),
        ] {
            let mut attempts = 0;
            let result = retry_capture(
                || {
                    attempts += 1;
                    Err::<(), _>(error.clone())
                },
                &[Duration::ZERO; 2],
            );
            assert_eq!(result.unwrap_err(), error);
            assert_eq!(attempts, 1);
        }
    }

    #[test]
    fn budget_exhaustion_preserves_the_last_observation() {
        let mut attempts = 0;
        let error = retry_capture(
            || {
                attempts += 1;
                Err::<(), _>(SourceError::Changed(attempts.to_string()))
            },
            &[Duration::ZERO; 2],
        )
        .unwrap_err();
        assert_eq!(error, SourceError::Changed("3".into()));
        assert_eq!(attempts, 3);
    }
}
