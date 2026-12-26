//! A disk reservation belongs to the exact checkout chosen after resolving
//! parents. Keep staging, charging and index replacement under one slot lease.
use super::admission::{Plan, Slot, View};
use super::source::{PinnedSource, BASE_REF};
use super::*;

/// Materializing a private workspace is dominated by writing the project files.
/// Git's own parallel checkout writes them on several workers, which is roughly
/// 40% faster on a few thousand files. Unknown configuration keys are ignored by
/// older Git versions, so this stays a pure speed-up.
fn checkout_parallelism() -> (String, &'static str) {
    let workers = std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(1)
        .min(8);
    (
        format!("checkout.workers={workers}"),
        "checkout.thresholdForParallelism=0",
    )
}

pub(super) struct CheckedOut<'a> {
    pub plan: Plan<'a>,
    pub base: String,
    pub parents: Parents,
}

pub(super) enum Parents {
    Direct(String),
    Compose(Vec<String>),
}

impl Parents {
    pub fn heads(&self) -> &[String] {
        match self {
            Self::Direct(head) => std::slice::from_ref(head),
            Self::Compose(heads) => heads,
        }
    }
}

impl<'a> Plan<'a> {
    pub fn checkout(
        self,
        check_space: impl FnOnce(&Path, &str, bool) -> Result<(), String>,
    ) -> Result<CheckedOut<'a>, String> {
        if self.slot != Slot::Existing {
            remove_private_git(self.path)?;
        }
        fs::create_dir_all(self.path).map_err(|e| e.to_string())?;
        canonical_workspace_path(self.path)?;

        let source = PinnedSource::pin(&self)?;
        let metadata = allocate_metadata(self.path, self.private)?;
        let inputs = source.bind(self.path, &metadata)?;
        let install = |target: &str| {
            let head = if target == BASE_REF {
                &inputs.base
            } else {
                target
            };
            self.install(&metadata, target, head, check_space)
        };

        let parents = if let [parent] = self.parents.as_slice() {
            let head = match inputs.parent(self.path, parent) {
                Ok(head) => head,
                Err(error) => {
                    // Leave a usable base when possible, but report the missing
                    // parent even if restoring the base also fails.
                    let _ = install(BASE_REF);
                    return Err(error);
                }
            };
            let direct = git(
                self.path,
                &["merge-base", "--is-ancestor", &inputs.base, &head],
            )
            .is_ok();
            if direct {
                install(&head)?;
                Parents::Direct(head)
            } else {
                install(BASE_REF)?;
                Parents::Compose(vec![head])
            }
        } else {
            install(BASE_REF)?;
            let heads = self
                .parents
                .iter()
                .map(|parent| inputs.parent(self.path, parent))
                .collect::<Result<_, _>>()?;
            Parents::Compose(heads)
        };
        Ok(CheckedOut {
            base: inputs.base,
            plan: self,
            parents,
        })
    }

    fn install(
        &self,
        metadata: &Path,
        target: &str,
        head: &str,
        check_space: impl FnOnce(&Path, &str, bool) -> Result<(), String>,
    ) -> Result<(), String> {
        let path = self.path;
        let _lease = SlotGitGuard::acquire(path)?;
        let index = metadata.join("index");
        let indexed = index.is_file();
        let cold = self.private
            && !indexed
            && (self.slot == Slot::Fresh
                || fs::read_dir(path).is_ok_and(|mut dir| dir.next().is_none()));
        // Charge only the Git delta still owed after verified sparse/CoW seeds.
        let staged =
            cold.then(|| crate::workspace_view::prime_checkout(&self.source, path, head, true));
        let incremental = indexed || staged.as_ref().is_some_and(|stage| stage.indexed);
        if let Err(error) = check_space(path, target, incremental) {
            if let Some(stage) = staged {
                if stage.indexed {
                    let _ = fs::remove_file(index);
                }
                stage.discard(path);
            }
            return Err(error);
        }

        // Preserve the last complete view until the gate accepts this reuse.
        if self.private && matches!(self.view, View::Project(_)) {
            crate::workspace_view::clear_ready(path)?;
        }
        if self.private && indexed && crate::workspace_view::is_bound(path) {
            crate::workspace_view::prime_checkout(&self.source, path, head, false);
        }
        let (workers, threshold) = checkout_parallelism();
        git(
            path,
            &[
                "-c",
                &workers,
                "-c",
                threshold,
                "checkout",
                "-q",
                "-f",
                "-B",
                "pi-n-node",
                target,
            ],
        )?;
        Ok(())
    }
}

fn allocate_metadata(path: &Path, private: bool) -> Result<PathBuf, String> {
    allocate_private_git(path)?;
    if !private {
        return Ok(path.join(".git"));
    }
    let metadata = private_git_dir(path).ok_or("Missing private Graph Git metadata")?;
    let _lease = SlotGitGuard::acquire(path)?;
    for lock in ["index.lock", "HEAD.lock", "config.lock"] {
        let file = metadata.join(lock);
        if file.exists() {
            let _ = fs::remove_file(file);
        }
    }
    Ok(metadata)
}
