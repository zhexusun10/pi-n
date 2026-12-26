//! OS data and cache roots and the desktop-only workspace policy.
use super::*;

#[cfg(test)]
fn inherited_host_data_dir() -> Option<&'static PathBuf> {
    static INHERITED: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    INHERITED
        .get_or_init(|| {
            // When `cargo test` runs inside a Pi^n agent subprocess, it
            // inherits the enclosing host app's live `PI_N_DATA_DIR` alongside
            // `PI_N_ENVIRONMENT_DATA`. Ignore that inherited host path so unit
            // tests never pollute real user data, while still honoring any
            // explicit `PI_N_DATA_DIR` override set by a caller or test.
            let env_data = crate::native::environment_path("PI_N_ENVIRONMENT_DATA")?;
            crate::native::environment_path("PI_N_DATA_DIR")
                .filter(|dir| crate::path_identity::same_path(dir, &env_data))
        })
        .as_ref()
}

pub fn data_root() -> PathBuf {
    #[cfg(test)]
    let configured = crate::native::environment_path("PI_N_DATA_DIR").filter(|dir| {
        inherited_host_data_dir()
            .is_none_or(|inherited| !crate::path_identity::same_path(dir, inherited))
    });
    #[cfg(not(test))]
    let configured = crate::native::environment_path("PI_N_DATA_DIR");
    let path = configured.unwrap_or_else(|| {
        // Unit tests must never write shadow/workspace data into the
        // checkout; integration fixtures call `ensure_test_data_root()`
        // explicitly because this library is compiled without `cfg(test)`.
        #[cfg(test)]
        {
            crate::ensure_test_data_root()
        }
        #[cfg(not(test))]
        {
            default_data_root(std::env::consts::OS, |name| {
                crate::native::environment_path(name)
            })
        }
    });
    let path = if path.is_relative() {
        std::env::current_dir()
            .map(|cwd| cwd.join(&path))
            .unwrap_or(path)
    } else {
        path
    };
    // The server canonicalizes this directory after creating it. Other
    // callers (notably the execution sandbox) must resolve the same root,
    // including configured relative paths and platform aliases.
    #[cfg(target_os = "macos")]
    {
        crate::path_identity::actual_path(&path)
            .unwrap_or_else(|_| path.canonicalize().unwrap_or(path))
    }
    #[cfg(not(target_os = "macos"))]
    {
        path.canonicalize().unwrap_or(path)
    }
}

/// Persistent browser/CLI runtime data defaults to an OS user-data directory
/// outside any project checkout so agents targeting Pi^n itself are never
/// blocked by the runtime-data-inside-project isolation guard. Kept separate
/// from the desktop app's `io.github.zhexusun10.pi-n/data` store (avoiding
/// `runtime.lock` contention) and from `default_cache_root()`.
fn default_data_root(platform: &str, env: impl Fn(&str) -> Option<PathBuf>) -> PathBuf {
    let home = if platform == "windows" {
        env("USERPROFILE").or_else(|| env("HOME"))
    } else {
        env("HOME").or_else(|| env("USERPROFILE"))
    }
    .unwrap_or_else(std::env::temp_dir);
    match platform {
        "windows" => env("APPDATA")
            .unwrap_or_else(|| home.join("AppData/Roaming"))
            .join("Pi-n")
            .join("data"),
        "macos" => home.join("Library/Application Support/Pi-n/data"),
        _ => env("XDG_DATA_HOME")
            .unwrap_or_else(|| home.join(".local/share"))
            .join("pi-n")
            .join("data"),
    }
}

/// Large disposable workspace/engine caches must not live beside the checkout.
/// Runtime records stay at data_root() so existing conversations remain visible.
fn default_cache_root(platform: &str, env: impl Fn(&str) -> Option<PathBuf>) -> PathBuf {
    let home = if platform == "windows" {
        env("USERPROFILE").or_else(|| env("HOME"))
    } else {
        env("HOME").or_else(|| env("USERPROFILE"))
    }
    .unwrap_or_else(std::env::temp_dir);
    match platform {
        "windows" => env("LOCALAPPDATA")
            .unwrap_or_else(|| home.join("AppData/Local"))
            .join("Pi-n"),
        "macos" => home.join("Library/Caches/Pi-n"),
        _ => env("XDG_CACHE_HOME")
            .unwrap_or_else(|| home.join(".cache"))
            .join("pi-n"),
    }
}

fn absolute_path(path: PathBuf) -> PathBuf {
    if path.is_relative() {
        std::env::current_dir()
            .map(|cwd| cwd.join(&path))
            .unwrap_or(path)
    } else {
        path
    }
}

fn absolute_cache_path(path: PathBuf) -> PathBuf {
    let path = absolute_path(path);
    #[cfg(target_os = "macos")]
    {
        crate::path_identity::actual_path(&path)
            .unwrap_or_else(|_| path.canonicalize().unwrap_or(path))
    }
    #[cfg(not(target_os = "macos"))]
    {
        path.canonicalize().unwrap_or(path)
    }
}

/// Host-user resource locks must not follow a per-backend cache override.
pub(crate) fn host_cache_root() -> PathBuf {
    absolute_cache_path(default_cache_root(std::env::consts::OS, |name| {
        std::env::var_os(name).map(PathBuf::from)
    }))
}

pub fn cache_root() -> PathBuf {
    absolute_cache_path(
        crate::native::environment_path("PI_N_CACHE_DIR").unwrap_or_else(|| {
            default_cache_root(std::env::consts::OS, |name| {
                std::env::var_os(name).map(PathBuf::from)
            })
        }),
    )
}

pub(crate) fn native_runtime_parent() -> PathBuf {
    // Keep the leaf spelling so storage can reject a linked/redirected parent.
    absolute_path(
        crate::native::environment_path("PI_N_NATIVE_RUNTIME_PARENT")
            .unwrap_or_else(|| cache_root().join("workspaces/.pi-n-workspaces")),
    )
}

pub(crate) fn workspaces_parent(data: &Path) -> PathBuf {
    absolute_cache_path(
        crate::native::environment_path("PI_N_WORKSPACE_PARENT").unwrap_or_else(|| {
            // Fixture/unit-test checkouts are disposable with their test data. Real
            // execution must stay outside both source and protected session data.
            if cfg!(any(test, feature = "fixture")) {
                data.join("workspaces")
            } else {
                cache_root().join("workspaces")
            }
        }),
    )
}

#[cfg(test)]
mod cache_path_tests {
    use super::*;

    #[test]
    fn windows_cache_defaults_to_local_appdata_not_desktop() {
        let profile = PathBuf::from("C:/Users/test");
        let local = PathBuf::from("D:/LocalAppData");
        let root = default_cache_root("windows", |name| match name {
            "USERPROFILE" => Some(profile.clone()),
            "LOCALAPPDATA" => Some(local.clone()),
            _ => None,
        });
        assert_eq!(root, local.join("Pi-n"));
        assert_eq!(
            default_cache_root("windows", |name| (name == "USERPROFILE")
                .then(|| profile.clone())),
            profile.join("AppData/Local/Pi-n")
        );
    }

    #[test]
    fn unix_caches_use_os_conventions() {
        let home = PathBuf::from("/users/test");
        let xdg = PathBuf::from("/custom/cache");
        let env = |name: &str| match name {
            "HOME" => Some(home.clone()),
            "XDG_CACHE_HOME" => Some(xdg.clone()),
            _ => None,
        };
        assert_eq!(
            default_cache_root("macos", env),
            home.join("Library/Caches/Pi-n")
        );
        assert_eq!(default_cache_root("linux", env), xdg.join("pi-n"));
        assert_eq!(
            default_cache_root("linux", |name| (name == "HOME").then(|| home.clone())),
            home.join(".cache/pi-n")
        );
    }

    #[test]
    fn default_data_root_uses_external_os_data_dirs_separate_from_caches() {
        let profile = PathBuf::from("C:/Users/test");
        let roaming = PathBuf::from("D:/RoamingAppData");
        let local = PathBuf::from("D:/LocalAppData");
        let win_env = |name: &str| match name {
            "USERPROFILE" => Some(profile.clone()),
            "APPDATA" => Some(roaming.clone()),
            "LOCALAPPDATA" => Some(local.clone()),
            _ => None,
        };
        assert_eq!(
            default_data_root("windows", win_env),
            roaming.join("Pi-n/data")
        );
        assert_ne!(
            default_data_root("windows", win_env),
            default_cache_root("windows", win_env)
        );
        assert_eq!(
            default_data_root("windows", |name| (name == "USERPROFILE")
                .then(|| profile.clone())),
            profile.join("AppData/Roaming/Pi-n/data")
        );

        let home = PathBuf::from("/users/test");
        let xdg_data = PathBuf::from("/custom/data");
        let xdg_cache = PathBuf::from("/custom/cache");
        let unix_env = |name: &str| match name {
            "HOME" => Some(home.clone()),
            "XDG_DATA_HOME" => Some(xdg_data.clone()),
            "XDG_CACHE_HOME" => Some(xdg_cache.clone()),
            _ => None,
        };
        assert_eq!(
            default_data_root("macos", unix_env),
            home.join("Library/Application Support/Pi-n/data")
        );
        assert_eq!(
            default_data_root("linux", unix_env),
            xdg_data.join("pi-n/data")
        );
        assert_ne!(
            default_data_root("linux", unix_env),
            default_cache_root("linux", unix_env)
        );
        assert_eq!(
            default_data_root("linux", |name| (name == "HOME").then(|| home.clone())),
            home.join(".local/share/pi-n/data")
        );
    }
}

#[cfg(test)]
mod workspace_guard_tests {
    use super::*;

    #[test]
    fn desktop_guard_matches_only_system_desktop_roots() {
        let home = PathBuf::from("C:/Users/test");
        let env = |name: &str| match name {
            "USERPROFILE" => Some(home.clone()),
            "OneDrive" => Some(home.join("OneDrive")),
            _ => None,
        };
        assert!(is_desktop_workspace(&home.join("Desktop"), "windows", env));
        assert!(is_desktop_workspace(
            &home.join("OneDrive").join("Desktop"),
            "windows",
            env
        ));
        assert!(is_desktop_workspace(
            &PathBuf::from(r"\\?\c:\users\test\desktop"),
            "windows",
            env
        ));
        assert!(!is_desktop_workspace(
            &home.join("DesktopX"),
            "windows",
            env
        ));
        assert!(!is_desktop_workspace(
            &home.join("Desktop").join("project"),
            "windows",
            env
        ));
        assert!(is_desktop_workspace(
            &PathBuf::from("/home/test/Desktop"),
            "linux",
            |name| (name == "HOME").then(|| PathBuf::from("/home/test"))
        ));
        assert!(!is_desktop_workspace(
            &PathBuf::from("/home/test/DesktopX"),
            "linux",
            |name| (name == "HOME").then(|| PathBuf::from("/home/test"))
        ));
        let mac_home = tempfile::tempdir().unwrap();
        let mac_desktop = mac_home.path().join("Desktop");
        fs::create_dir(&mac_desktop).unwrap();
        let mac_env = |name: &str| (name == "HOME").then(|| mac_home.path().to_path_buf());
        let lower_spelling = mac_home.path().join("desktop");
        assert_eq!(
            is_desktop_workspace(&lower_spelling, "macos", mac_env),
            crate::path_identity::same_path(&lower_spelling, &mac_desktop)
        );
        assert!(!is_desktop_workspace(
            &mac_desktop.join("Project"),
            "macos",
            mac_env
        ));
    }
}

/// Compile snapshots include ignored files. Never collect the entire system
/// desktop into shadow Git history, but allow projects underneath it.
fn is_desktop_workspace(
    candidate: &Path,
    platform: &str,
    env: impl Fn(&str) -> Option<PathBuf>,
) -> bool {
    let home = if platform == "windows" {
        env("USERPROFILE").or_else(|| env("HOME"))
    } else {
        env("HOME").or_else(|| env("USERPROFILE"))
    };
    let Some(home) = home else { return false };
    let mut roots = vec![home.join("Desktop")];
    if platform == "windows" {
        // Redirected desktops live under the OneDrive roots, not the profile.
        for key in ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"] {
            if let Some(root) = env(key) {
                roots.push(root.join("Desktop"));
            }
        }
    }
    if platform == "macos" {
        return roots
            .iter()
            .any(|root| crate::path_identity::same_path(candidate, root));
    }
    let normalize = |path: &Path| {
        let text = path.to_string_lossy();
        let text = text.strip_prefix(r"\\?\").unwrap_or(&text);
        let text = text.replace('\\', "/");
        let text = text.trim_end_matches('/').to_string();
        // Windows path bindings may differ only in case and separators.
        if platform == "windows" {
            text.to_lowercase()
        } else {
            text
        }
    };
    let target = normalize(candidate);
    roots.iter().any(|root| normalize(root) == target)
}

pub(crate) fn direct_only(candidate: &Path) -> bool {
    let probe = candidate
        .canonicalize()
        .unwrap_or_else(|_| candidate.to_path_buf());
    is_desktop_workspace(&probe, std::env::consts::OS, |name| {
        std::env::var_os(name).map(PathBuf::from)
    })
}

pub(crate) fn validate_compile_workspace(repository: &Path) -> Result<(), String> {
    if direct_only(repository) {
        return Err("系统桌面仅支持 Direct 模式。要使用 Compile，请选择具体的项目文件夹。".into());
    }
    Ok(())
}
