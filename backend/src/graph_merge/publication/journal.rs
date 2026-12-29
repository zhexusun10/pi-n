//! A journal directory is a cache address, not proof of its contents. Bind the
//! attempt before capture, and the completion boundary to the exact SQLite start.
//! Restart never calls select_attempt, record_delivery, or checkout.
use super::*;
use crate::model::Publication;
use crate::path_safety::real_child_path;

pub(super) fn latest(root: &Path) -> Result<(u32, PathBuf), String> {
    let mut latest = 0;
    for entry in fs::read_dir(root).map_err(|e| e.to_string())? {
        let name = entry.map_err(|e| e.to_string())?.file_name();
        if let Some(id) = name.to_str().and_then(|s| s.parse::<u32>().ok()) {
            if name != format!("{id:08}").as_str() {
                return Err("Ambiguous publication attempt".into());
            }
            latest = latest.max(id);
        }
    }
    let current = root.join(format!("{latest:08}"));
    real_child_path(root, &current, false)?;
    Ok((latest, current))
}

fn binding(repository: &Path, journal: &Path, heads: &[String]) -> Result<Vec<u8>, String> {
    // Includes the Run-owned directory and the attempt number. Do not rely
    // on the shortened hash of sorted heads in the parent directory name.
    let source = repository.canonicalize().map_err(|e| e.to_string())?;
    serde_json::to_vec(&(source, journal, heads)).map_err(|e| e.to_string())
}

pub(super) fn bind(repository: &Path, journal: &Path, heads: &[String]) -> Result<(), String> {
    if !journal.try_exists().map_err(|e| e.to_string())? {
        fs::create_dir(journal).map_err(|e| e.to_string())?;
        // A missing binding on a pre-existing directory is never upgraded in place.
        save_once(
            &journal.join("delivery.json"),
            &binding(repository, journal, heads)?,
        )
    } else {
        check_binding(repository, journal, heads)
    }
}

pub(super) fn check_binding(repository: &Path, journal: &Path, heads: &[String]) -> Result<(), String> {
    for name in [
        "delivery.json",
        "input.json",
        "prepared.json",
        "source-branch",
        "original-index",
        "index-missing",
        "installed",
        "applying",
        "completion.json",
    ] {
        real_child_path(journal, &journal.join(name), true)?;
    }
    if read_optional(&journal.join("delivery.json"))? != Some(binding(repository, journal, heads)?) {
        return Err("Unverified publication journal; verify the original Run and delivery".into());
    }
    Ok(())
}

pub(super) fn prepared(journal: &Path) -> Result<Option<Prepared>, String> {
    let Some(bytes) = read_optional(&journal.join("prepared.json"))? else {
        return Ok(None);
    };
    let prepared: Prepared = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    let input = serde_json::to_vec(&(&prepared.source_head, &prepared.input)).map_err(|e| e.to_string())?;
    if prepared.attempt != journal || read_optional(&journal.join("input.json"))? != Some(input) {
        return Err("Publication preparation does not belong to this attempt".into());
    }
    Ok(Some(prepared))
}

/// Created only after checking the current journal binding, preparation,
/// installed marker and result. Publishing it is separate: the Run must
/// first persist its change summary and decide whether Git alone suffices.
pub(crate) struct Installation {
    journal: PathBuf,
    completion: Vec<u8>,
}

impl Installation {
    pub(crate) fn ready(self) -> Result<(), String> {
        save_once(&self.journal.join("completion.json"), &self.completion)
    }
}

pub(crate) struct RunDelivery<'a> {
    pub(crate) path: PathBuf,
    sequence: i64,
    publication: &'a Publication,
}

impl<'a> RunDelivery<'a> {
    pub(crate) fn new(
        root: &Path,
        run: &str,
        sequence: i64,
        publication: &'a Publication,
    ) -> Result<Self, String> {
        let id = uuid::Uuid::parse_str(run).map_err(|e| e.to_string())?;
        if id.to_string() != run {
            return Err("Invalid publication owner".into());
        }
        let workspace = publication_workspace(Path::new(&publication.repository), &publication.heads)?;
        let path = workspace::workspaces_parent(root)
            .join(".pi-n-worktrees")
            .join(run)
            .join(workspace.file_name().ok_or("Invalid publication workspace")?);
        Ok(Self { path, sequence, publication })
    }

    fn attempt(&self) -> Result<(PathBuf, Prepared), String> {
        let publication = self.publication;
        let root = self.path.with_extension("publication");
        let parent = root
            .parent()
            .and_then(Path::parent)
            .ok_or("Invalid publication path")?;
        real_child_path(parent, &root, false)?.ok_or("Missing publication journal")?;
        let (_, journal) = latest(&root)?;
        check_binding(Path::new(&publication.repository), &journal, &publication.heads)?;
        let prepared = prepared(&journal)?.ok_or("Missing publication preparation")?;
        if !installed(&journal, &prepared.result)? {
            return Err("Missing verified installation".into());
        }
        Ok((journal, prepared))
    }

    pub(crate) fn installation(&self, head: &str) -> Result<Installation, String> {
        let (journal, prepared) = self.attempt()?;
        if prepared.result != head {
            return Err("Mismatched publication result".into());
        }
        Ok(Installation { journal, completion: self.completion(&prepared)? })
    }

    fn completion(&self, prepared: &Prepared) -> Result<Vec<u8>, String> {
        serde_json::to_vec(&(self.sequence, prepared)).map_err(|e| e.to_string())
    }

    pub(crate) fn verify(&self, branch: Option<&str>) -> Result<String, String> {
        let publication = self.publication;
        let repository = Path::new(&publication.repository);
        workspace::validate_binding(repository)?;
        let (journal, prepared) = self.attempt()?;
        if read_optional(&journal.join("completion.json"))? != Some(self.completion(&prepared)?) {
            return Err("Missing or mismatched publication completion evidence".into());
        }
        if workspace::is_standard_git(repository) != branch.is_some()
            || journal.join("source-branch").exists() != branch.is_some()
        {
            return Err("Publication checkout type changed".into());
        }
        if branch.is_some() {
            verify_source(repository, &journal, &prepared, false, branch)
                .map_err(|e| e.into_source_error().to_string())?;
        }
        workspace::shadow_repo_if_exists(repository)?.ok_or("Missing publication objects")?;
        for oid in std::iter::once(&prepared.result)
            .chain([&prepared.input])
            .chain(&publication.heads)
        {
            if !matches!(oid.len(), 40 | 64) || !oid.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err("Invalid publication commit".into());
            }
            repository_git(
                repository,
                &["merge-base", "--is-ancestor", oid, &prepared.result],
            )?;
        }
        Ok(prepared.result)
    }
}
