//! Workspace identity shared by allocation and recovery.
use super::*;

impl Runtime {
    pub(super) fn same_workspace_path(left: &Path, right: &Path) -> bool {
        crate::path_identity::same_path(left, right)
    }
}
