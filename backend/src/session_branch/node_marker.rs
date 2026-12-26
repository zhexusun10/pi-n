//! A queued edit owns one writer until dispatch consumes the cut. The Run
//! lock protects publication. Session setup, export and fork also serialize
//! repairs on the writer's session gate.
use super::{edit_tree, files, verify_edited_session, Session};
use crate::model::{EventKind, Execution, NodeSessionCut, Snapshot};
use std::path::Path;

const CHANGED: &str = "The edited Pi session changed; reload the conversation";

pub(crate) struct NodeMarker<'a> {
    run: &'a str,
    writer: &'a Execution,
    cut: &'a NodeSessionCut,
}

impl<'a> NodeMarker<'a> {
    pub(crate) fn pending(state: &'a Snapshot, writer: &Execution) -> Result<Option<Self>, String> {
        let node = &writer.node;
        let cut = match state.pending_node_edit(node) {
            Some(EventKind::ConversationEdited {
                session_cut: Some(cut),
                ..
            }) => cut,
            // Legacy edits predate transfers. An explicit fork cannot
            // represent a failed start with no conversation to verify.
            Some(EventKind::ConversationEdited {
                writer_execution_id: Some(_),
                ..
            }) => {
                return Err("Missing edited Pi writer evidence".into());
            }
            _ => return Ok(None),
        };
        let writer = state
            .node_edit_writer(node)
            .filter(|w| w.id == writer.id && w.session_id == writer.session_id)
            .ok_or(CHANGED)?;
        Ok(Some(Self {
            run: &state.run_id,
            writer,
            cut,
        }))
    }

    /// Called under the Run and session locks immediately after COMMIT.
    pub(crate) fn publish(
        root: &Path,
        state: &Snapshot,
        node: &str,
        session: &str,
    ) -> Result<(), String> {
        let writer = state
            .node_edit_writer(node)
            .filter(|w| w.session_id == session)
            .ok_or(CHANGED)?;
        let Some(pending) = NodeMarker::pending(state, writer)? else {
            return Ok(());
        };
        let directory = files::node_directory(root, &state.node_session_origin(writer).id)?;
        pending.complete(&directory)
    }

    fn complete(&self, directory: &Path) -> Result<(), String> {
        let marker = self.cut.marker.as_deref().ok_or(CHANGED)?;
        edit_tree::ensure_marker(directory, &self.writer.session_id, self.cut, marker)
    }

    fn verify(&self, directory: &Path) -> Result<Session, String> {
        verify_edited_session(
            directory,
            &self.writer.session_id,
            Path::new(&self.writer.worktree),
            &self.cut.writer_seal,
        )
    }

    /// Normal dispatch only reads the file. An export holding the setup
    /// gate must not turn a valid, complete marker into a scheduling failure.
    pub(crate) fn admission_seal(&self, directory: &Path) -> Result<[u8; 20], String> {
        if self.verify(directory).is_err() {
            let access = crate::process_control::session_access(&self.writer.session_id)?;
            let _gate = access.try_lock().map_err(|_| {
                "Cannot repair an edit while this session is busy; retry after setup finishes"
            })?;
            self.open_locked(directory)?;
        }
        Ok(self.cut.writer_seal)
    }

    /// Fork and export need the verified handle, not a path to reopen.
    /// A detached export can carry a stale snapshot. Before appending any
    /// bytes recheck the exact pending cut against the durable projection.
    /// Callers hold the session gate through this operation.
    pub(crate) fn open_locked(&self, directory: &Path) -> Result<Session, String> {
        match self.verify(directory) {
            Ok(session) => return Ok(session),
            Err(error) if self.cut.marker.is_none() => return Err(error),
            Err(_) => {}
        }
        let root = files::managed_root(directory).ok_or(CHANGED)?;
        let current =
            crate::store::Store::open_reader(&root.join("events.sqlite"))?.load(self.run)?;
        let pending = NodeMarker::pending(&current, self.writer)?.ok_or(CHANGED)?;
        if pending.cut != self.cut {
            return Err(CHANGED.into());
        }
        pending.complete(directory)?;
        self.verify(directory)
    }
}
