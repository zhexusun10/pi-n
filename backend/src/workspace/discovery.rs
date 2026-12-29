//! Native folder chooser and repository inspection. These reads never provision a checkout.
use super::*;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryInfo {
    pub path: String,
    pub name: String,
    pub branch: String,
    pub head: String,
    pub clean: bool,
    #[serde(default)]
    pub is_shadow: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDirectory {
    pub path: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(optional, as = "Option<_>")]
    pub direct_only: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct PickResult {
    pub supported: bool,
    pub repository: Option<WorkspaceDirectory>,
    pub cancelled: bool,
}

pub fn pick_folder() -> Result<Option<PathBuf>, String> {
    #[cfg(target_os = "macos")]
    {
        let script = r#"
            try
                tell application (path to frontmost application as text)
                    set chosenFolder to choose folder with prompt "请选择本地项目文件夹"
                    return POSIX path of chosenFolder
                end tell
            on error number -128
                return ""
            end try
        "#;
        let mut output = Command::new("osascript").arg("-e").arg(script).output();

        if !matches!(&output, Ok(out) if out.status.success()) {
            // Without Automation permission for the frontmost app, the dialog
            // belongs to this background osascript process; activate it so the
            // picker is not hidden behind the browser.
            let fallback_script = r#"
                try
                    activate
                    set chosenFolder to choose folder with prompt "请选择本地项目文件夹"
                    return POSIX path of chosenFolder
                on error number -128
                    return ""
                end try
            "#;
            output = Command::new("osascript")
                .arg("-e")
                .arg(fallback_script)
                .output();
        }

        match output {
            Ok(out) if out.status.success() => {
                let path_str = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !path_str.is_empty() {
                    Ok(Some(PathBuf::from(path_str)))
                } else {
                    Ok(None)
                }
            }
            Ok(out) => Err(format!(
                "macOS folder picker failed with exit status: {}",
                out.status
            )),
            Err(err) => Err(format!("macOS folder picker is unavailable: {err}")),
        }
    }
    #[cfg(target_os = "windows")]
    {
        // The script is constant: the selected path is returned through stdout,
        // never interpolated into PowerShell source. The backend is a background
        // process, so an unowned dialog can open behind the browser that started
        // the request. Give it an invisible topmost owner so the picker is
        // always visible above the page the user clicked from.
        let script = r#"
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[System.Windows.Forms.Application]::EnableVisualStyles()
$owner = New-Object System.Windows.Forms.Form
$owner.Text = 'Pi^n folder picker'
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$owner.Size = New-Object System.Drawing.Size(1, 1)
$owner.Opacity = 0
$owner.Show()
try {
  $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
  $dialog.Description = 'Select a project folder'
  $dialog.ShowNewFolderButton = $false
  if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::Out.WriteLine($dialog.SelectedPath)
  }
} finally {
  $owner.Close()
  $owner.Dispose()
}
"#;
        let output = Command::new("powershell.exe")
            .args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-STA",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                script,
            ])
            .output()
            .map_err(|error| format!("Windows folder picker is unavailable: {error}"))?;
        if !output.status.success() {
            return Err(
                "Windows folder picker failed; use the absolute path prompt instead".into(),
            );
        }
        let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
        Ok((!path.is_empty()).then(|| PathBuf::from(path)))
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Ok(None)
    }
}

pub fn pick_repository() -> Result<PickResult, String> {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        let folder = match pick_folder() {
            Ok(Some(folder)) => folder,
            Ok(None) => {
                return Ok(PickResult {
                    supported: true,
                    repository: None,
                    cancelled: true,
                });
            }
            Err(err) => {
                eprintln!("Native folder picker unavailable: {err}");
                return Ok(PickResult {
                    supported: false,
                    repository: None,
                    cancelled: false,
                });
            }
        };

        let info = inspect_directory(Some(&folder))?;
        if let Some(info) = info {
            Ok(PickResult {
                supported: true,
                repository: Some(info),
                cancelled: false,
            })
        } else {
            Err(format!(
                "所选目录「{}」无法初始化为有效工作区。",
                folder.display()
            ))
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Ok(PickResult {
            supported: false,
            repository: None,
            cancelled: false,
        })
    }
}

/// Browsing and binding must return exactly the same host spelling, including
/// on case-insensitive macOS volumes. A lossy path cannot be selected safely.
pub(super) fn resolved_directory_path(path: &Path) -> Result<PathBuf, String> {
    let canonical = canonical_workspace_path(path)?;
    #[cfg(target_os = "macos")]
    let canonical = crate::path_identity::actual_path(&canonical).unwrap_or(canonical);
    if canonical.to_str().is_none() {
        return Err("Workspace path is not valid UTF-8".into());
    }
    Ok(canonical)
}

/// Navigation needs a directory identity, not a Git repository or its state.
/// Preserve the selected directory even when its .git metadata is unavailable.
pub fn inspect_directory(target: Option<&Path>) -> Result<Option<WorkspaceDirectory>, String> {
    let candidate = match target {
        Some(path) => path.to_path_buf(),
        None => std::env::current_dir().map_err(|error| error.to_string())?,
    };
    if !candidate.is_dir() {
        return Ok(None);
    }
    let canonical = resolved_directory_path(&candidate)?;
    validate_binding(&canonical)?;
    let path = normalize_workspace_display_path(&canonical);
    let name = canonical
        .file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_else(|| path.clone());
    Ok(Some(WorkspaceDirectory {
        path,
        name,
        direct_only: direct_only(&canonical),
    }))
}

fn detect_git_metadata_fast(candidate: &Path) -> Option<(PathBuf, String, String)> {
    // Use `open` (not `discover`) so a corrupt `.git` entry inside `candidate`
    // never climbs into an unrelated parent repository.
    let repo = git2::Repository::open(candidate).ok()?;
    let workdir = repo.workdir()?;
    let top_level = workdir
        .canonicalize()
        .unwrap_or_else(|_| workdir.components().collect());
    let (branch, head) = match repo.head() {
        Ok(reference) => {
            let branch = if repo.head_detached().unwrap_or(false) {
                "HEAD".to_string()
            } else {
                reference.shorthand().unwrap_or("HEAD").to_string()
            };
            let head = reference
                .peel_to_commit()
                .ok()
                .and_then(|commit| commit.as_object().short_id().ok())
                .and_then(|buf| buf.as_str().ok().map(str::to_owned))
                .unwrap_or_default();
            (branch, head)
        }
        Err(_) => ("HEAD".to_string(), String::new()),
    };
    Some((top_level, branch, head))
}

/// Git-aware metadata for execution and internal discovery. Sidebar navigation
/// uses `inspect_directory` instead.
pub fn detect(target: Option<&Path>) -> Result<Option<RepositoryInfo>, String> {
    let candidate = match target {
        Some(path) => {
            if !path.exists() {
                return Ok(None);
            }
            path.to_path_buf()
        }
        None => match std::env::current_dir() {
            Ok(dir) => dir,
            Err(_) => return Ok(None),
        },
    };

    if is_standard_git(&candidate) {
        let (top_level, branch, head) = match detect_git_metadata_fast(&candidate) {
            Some(metadata) => metadata,
            None => {
                let top_level = match git(&candidate, &["rev-parse", "--show-toplevel"]) {
                    Ok(top) => PathBuf::from(top),
                    Err(_) => return Ok(None),
                };
                let branch = git(&top_level, &["rev-parse", "--abbrev-ref", "HEAD"])
                    .unwrap_or_else(|_| "HEAD".into());
                let head = git(&top_level, &["rev-parse", "--short", "HEAD"]).unwrap_or_default();
                (top_level, branch, head)
            }
        };
        #[cfg(target_os = "macos")]
        let top_level = crate::path_identity::actual_path(&top_level).unwrap_or(top_level);
        let path_str = normalize_workspace_display_path(&top_level);
        let name = top_level
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| path_str.clone());
        // 避免在添加/检测工作区时全量递归扫描大仓库的 untracked 状态导致 CPU 与 I/O 过载；
        // 前端仅消费分支与提交元信息，初始 clean 状态默认为 true。
        let clean = true;

        Ok(Some(RepositoryInfo {
            path: path_str,
            name,
            branch,
            head,
            clean,
            is_shadow: false,
        }))
    } else if candidate.is_dir() {
        // A pure filesystem report: never create, read or delete shadow Git
        // metadata here. The snapshot is materialized lazily on first dispatch.
        let canonical = canonical_workspace_path(&candidate)?;
        #[cfg(target_os = "macos")]
        let canonical = crate::path_identity::actual_path(&canonical).unwrap_or(canonical);
        let path_str = normalize_workspace_display_path(&canonical);
        let name = canonical
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| path_str.clone());

        Ok(Some(RepositoryInfo {
            path: path_str,
            name,
            branch: "shadow".into(),
            head: String::new(),
            clean: true,
            is_shadow: true,
        }))
    } else {
        Ok(None)
    }
}
