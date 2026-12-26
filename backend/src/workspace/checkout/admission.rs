//! Bind parent names, source and destination before mutating a slot.
//! A checkout in the source itself never acquires a private target.
use super::*;

pub(super) struct Request<'a> {
    pub repository: &'a Path,
    pub path: &'a Path,
    pub base: &'a str,
    pub parents: &'a [String],
    pub expected_source_head: &'a str,
    pub run_id: Option<&'a str>,
    pub view: View<'a>,
}

#[derive(Clone, Copy)]
pub(super) enum View<'a> {
    Composition,
    Project(&'a [String]),
}

impl<'a> View<'a> {
    pub fn from_scope(prepare: bool, exclusions: &'a [String]) -> Self {
        if prepare {
            Self::Project(exclusions)
        } else {
            Self::Composition
        }
    }
}

pub(super) enum Admission<'a> {
    InPlace(String),
    Separate(Plan<'a>),
}

pub(super) struct Plan<'a> {
    pub source: PathBuf,
    pub path: &'a Path,
    pub base: String,
    pub parents: Vec<ParentRef>,
    pub private: bool,
    pub slot: Slot,
    pub view: View<'a>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Slot {
    Fresh,
    ResetMetadata,
    Existing,
}

impl Slot {
    fn inspect(path: &Path, exists: bool, private: bool) -> Result<Self, String> {
        if !exists && !path.is_symlink() {
            // A deleted slot can leave its hidden Git index and HEAD behind.
            return Ok(Self::Fresh);
        }
        if private && !has_private_git(path) {
            if let Some(metadata) = private_git_dir(path) {
                // Never discard an unsupported layout to repair an interrupted init.
                if metadata.join("HEAD").exists() && !metadata.join("workspace-layout-v4").is_file()
                {
                    return Err(
                        "Unsupported slot metadata; create a new Run (existing workspace retained)"
                            .into(),
                    );
                }
                return Ok(Self::ResetMetadata);
            }
        }
        Ok(Self::Existing)
    }
}

/// Never hand a user label to Git as a ref or revision expression.
pub(super) struct ParentRef {
    pub source: String,
    pub local: String,
}

impl ParentRef {
    fn resolve(parent: &str, run: Option<&str>) -> Result<Self, String> {
        let (id, source) =
            if matches!(parent.len(), 40 | 64) && parent.bytes().all(|b| b.is_ascii_hexdigit()) {
                (parent.to_owned(), format!("refs/pi-n/heads/{parent}"))
            } else {
                let run = run.ok_or("Named parent snapshots require a Run identity")?;
                let id = crate::compiler::node_id(parent);
                let source = format!("refs/pi-n/runs/{run}/nodes/{id}");
                (id, source)
            };
        Ok(Self {
            source,
            local: format!("refs/pi-n/parents/{id}"),
        })
    }
}

impl<'a> Request<'a> {
    pub fn project(
        repository: &'a Path,
        path: &'a Path,
        base: &'a str,
        parents: &'a [String],
    ) -> Self {
        Self {
            repository,
            path,
            base,
            parents,
            expected_source_head: base,
            run_id: None,
            view: View::Project(&[]),
        }
    }

    fn parent_refs(&self) -> Result<Vec<ParentRef>, String> {
        let run = self.run_id.or_else(|| {
            self.path
                .parent()?
                .file_name()?
                .to_str()
                .filter(|id| uuid::Uuid::parse_str(id).is_ok())
        });
        if let Some(id) = run {
            uuid::Uuid::parse_str(id).map_err(|_| "Invalid Run ID for parent snapshot")?;
        }
        self.parents
            .iter()
            .map(|name| ParentRef::resolve(name, run))
            .collect()
    }

    fn current_head(&self, source: &Path) -> Result<String, String> {
        if is_standard_git(self.repository) {
            return git(self.repository, &["rev-parse", "HEAD"]);
        }
        let shadow = shadow_repo_if_exists(source)?.ok_or_else(|| missing_shadow_error(source))?;
        let metadata = shadow.to_str().ok_or("Invalid shadow path")?;
        git(source, &["--git-dir", metadata, "rev-parse", "HEAD"])
    }

    pub fn admit(self) -> Result<Admission<'a>, String> {
        let parents = self.parent_refs()?;
        let (source, base) = source::bind(self.repository, self.base)?;
        // Source capture may be expensive. Resolve the destination after
        // capture, as close as possible to claiming the physical slot.
        let exists = self.path.try_exists().map_err(|e| e.to_string())?;
        let in_place = (exists || self.path.is_symlink())
            && crate::path_identity::same_path(&canonical_workspace_path(self.path)?, &source);
        if in_place {
            return self.current_head(&source).map(Admission::InPlace);
        }
        // Private composition uses the recorded source. A later publication
        // revalidates live changes before writing back to the user directory.
        if !is_standard_git(&source) {
            check_shadow_base(&source, self.expected_source_head)?;
        }
        let private = private_slot_layout(self.path);
        let slot = Slot::inspect(self.path, exists, private)?;
        Ok(Admission::Separate(Plan {
            source,
            path: self.path,
            base,
            parents,
            slot,
            private,
            view: self.view,
        }))
    }
}
