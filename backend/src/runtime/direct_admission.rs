//! A Direct opening is consumed once, under the destination Run mutex.
//! The opening and its output driver have separate commit boundaries.
use super::*;
use crate::store::{CommandReceipt, CommitError, CommitOptions};

pub(crate) struct DirectOpeningPlan {
    event: EventKind,
}

impl Runtime {
    pub(crate) fn prepare_direct(
        &self,
        run: &str,
        goal: String,
        config: DirectConfig,
        images: Option<Vec<ImageAttachment>>,
        literal_slash: bool,
        origin: DirectOrigin,
    ) -> Result<DirectOpeningPlan, String> {
        if run.is_empty() || self.state.run_id != run || !self.state.events.is_empty()
            || self.state.entry != RunEntry::Empty || self.active()
        {
            return Err("Direct requires an unused Run identity".into());
        }
        if origin == DirectOrigin::Imported {
            return Err("A Direct opening cannot import an existing conversation".into());
        }
        // Only the caller's Direct profile is frozen. No preferences row
        // or graph policy participates in the admission transaction.
        resolve_repository(&self.root, &Config::from(&config))?;
        let event = EventKind::DirectOpened {
            literal_slash: literal_slash && goal.starts_with('/'),
            goal,
            config,
            images,
            origin,
        };
        event.validate_current_format()?;
        Ok(DirectOpeningPlan { event })
    }

    /// Read an ambiguous COMMIT on a different connection. A visible row on
    /// the original writer could be its own still-uncommitted transaction.
    pub(crate) fn verify_direct_commit(
        &mut self,
        origin: DirectOrigin,
        receipt: Option<&CommandReceipt>,
    ) -> Result<(), String> {
        let reader = Store::open_reader(&self.root.join("events.sqlite"))?;
        if let Some(receipt) = receipt {
            let saved = reader.read_receipt(&receipt.token, now())?;
            if saved.as_ref() != Some(&receipt.payload) {
                return Err("No matching Direct operation receipt".into());
            }
        }
        let state = reader.load(&self.state.run_id)?;
        if state.direct_origin() != Some(origin) || state.events.len() != 1
            || !matches!(state.events[0].kind, EventKind::DirectOpened { .. })
        {
            return Err("No matching committed Direct opening".into());
        }
        if let Some(receipt) = receipt {
            receipt.committed.set(true);
        }
        self.replace_state(state)?;
        self.touch();
        Ok(())
    }
}

impl DirectOpeningPlan {
    pub(crate) fn commit<'a>(
        self,
        runtime: &mut Runtime,
        receipt: Option<&'a CommandReceipt>,
        after_commit: Box<dyn FnOnce() + 'a>,
    ) -> Result<(), CommitError> {
        runtime.commit_admission(
            vec![self.event],
            None,
            CommitOptions {
                select_run: true,
                receipt,
                after_commit: Some(after_commit),
                ..Default::default()
            },
        )
    }
}
