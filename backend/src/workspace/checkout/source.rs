//! Resolve graph refs in the host, then attach either a read-only alternate
//! or an independent fetch. The agent's own .git never owns these refs.
use super::admission::{ParentRef, Plan};
use super::*;

pub(super) const BASE_REF: &str = "refs/pi-n/base";

/// Public callers may pass the user's HEAD. Bind uncommitted and untracked
/// files once in that case. A retry with a recorded view never samples them.
pub(super) fn bind(repository: &Path, base: &str) -> Result<(PathBuf, String), String> {
    let source = canonical_workspace_path(repository)?;
    let base = if !crate::workspace_view::has_record(&source, base)
        && project_git(&source, &["rev-parse", "HEAD"]).ok().as_deref() == Some(base)
    {
        snapshot_repository(&source)?
    } else {
        base.to_owned()
    };
    Ok((source, base))
}

pub(super) struct PinnedSource<'a> {
    repository: &'a Path,
    git_dir: PathBuf,
    explicit: bool,
    base_ref: String,
}

enum Objects<'a> {
    Alternate(PinnedSource<'a>),
    Fetch(String),
}

pub(super) struct Inputs<'a> {
    pub base: String,
    objects: Objects<'a>,
}

impl<'a> PinnedSource<'a> {
    pub fn pin(plan: &'a Plan<'_>) -> Result<Self, String> {
        let repository = &plan.source;
        // Always take the shared shadow lock before the host ref lock.
        // Release both before initializing the private Git or invoking a gate.
        let shadow = shadow_use_lock(&shadow_repo_dir(repository)?)?;
        let _shadow = shadow.read().map_err(|e| e.to_string())?;
        let refs = host_ref_lock(repository)?;
        let _refs = refs.lock().map_err(|e| e.to_string())?;
        let git_dir = if is_standard_git(repository) {
            ensure_graph_metadata(repository)?
        } else {
            shadow_repo_if_exists(repository)?.ok_or_else(|| missing_shadow_error(repository))?
        };
        let base_ref = format!("refs/pi-n/heads/{}", plan.base);
        repository_git(repository, &["update-ref", &base_ref, &plan.base])?;
        drop(_refs);
        drop(_shadow);
        Ok(Self {
            explicit: !crate::path_identity::same_path(&git_dir, repository),
            repository,
            git_dir,
            base_ref,
        })
    }

    fn query(&self, args: &[&str]) -> Result<String, String> {
        if !self.explicit {
            return git(self.repository, args);
        }
        let mut command = vec![
            "--git-dir",
            self.git_dir.to_str().ok_or("Invalid shadow path")?,
        ];
        command.extend_from_slice(args);
        git(self.repository, &command)
    }

    pub fn bind(self, path: &Path, metadata: &Path) -> Result<Inputs<'a>, String> {
        let objects = PathBuf::from(self.query(&[
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "objects",
        ])?)
        .canonicalize()
        .map_err(|e| e.to_string())?;
        let base = self.query(&["rev-parse", &self.base_ref])?;
        let format = self
            .query(&["rev-parse", "--show-object-format=storage"])
            .unwrap_or_else(|_| "sha1".into());
        initialize(path, metadata, &format)?;
        let objects = if requires_fetch(&objects) {
            let url = git_file_url(&self.git_dir)?;
            fetch(path, &url, &self.base_ref, BASE_REF)?;
            Objects::Fetch(url)
        } else {
            // Git's alternates file needs native paths without a Windows
            // extended-length prefix. Reject lossy conversion on all platforms.
            objects.to_str().ok_or("Invalid Git object path")?;
            let native = crate::native::host_path(&objects);
            let directory = native.to_str().ok_or("Invalid Git object path")?;
            fs::write(
                metadata.join("objects/info/alternates"),
                format!("{directory}\n"),
            )
            .map_err(|e| e.to_string())?;
            git(path, &["update-ref", BASE_REF, &base])?;
            Objects::Alternate(self)
        };
        Ok(Inputs { base, objects })
    }
}

impl Inputs<'_> {
    pub fn parent(&self, path: &Path, parent: &ParentRef) -> Result<String, String> {
        match &self.objects {
            Objects::Alternate(source) => {
                let head = source.query(&["rev-parse", &parent.source])?;
                git(path, &["update-ref", &parent.local, &head])?;
            }
            Objects::Fetch(url) => fetch(path, url, &parent.source, &parent.local)?,
        }
        git(path, &["rev-parse", &parent.local])
    }
}

fn initialize(path: &Path, metadata: &Path, format: &str) -> Result<(), String> {
    // Alternates must agree with the source's object ID format.
    match format {
        "sha1" => git(path, &["init", "-q"])?,
        "sha256" => git(path, &["init", "-q", "--object-format=sha256"])?,
        _ => return Err(format!("Unsupported Git object format: {format}")),
    };
    raw_checkout_attributes(metadata)?;
    #[cfg(windows)]
    git(path, &["config", "core.longpaths", "true"])?;
    #[cfg(target_os = "macos")]
    git(path, &["config", "core.precomposeunicode", "false"])?;
    Ok(())
}

// A chain of alternate databases or promisor packs may read outside the
// sandbox's object-store grant. Fetch independently for these repositories.
fn requires_fetch(objects: &Path) -> bool {
    objects.join("info/alternates").is_file()
        || fs::read_dir(objects.join("pack")).is_ok_and(|entries| {
            entries.filter_map(Result::ok).any(|entry| {
                entry
                    .path()
                    .extension()
                    .is_some_and(|ext| ext == "promisor")
            })
        })
}

fn fetch(path: &Path, url: &str, remote: &str, local: &str) -> Result<(), String> {
    git(
        path,
        &[
            "fetch",
            "-q",
            "--no-tags",
            "--no-write-fetch-head",
            url,
            &format!("+{remote}:{local}"),
        ],
    )
    .map(|_| ())
}
