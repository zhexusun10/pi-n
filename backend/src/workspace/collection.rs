//! Shared path-selection rules for Git status, staging, and ordinary file copies.

#[cfg(target_os = "macos")]
use super::is_standard_git;
use super::{
    data_root, git, private_git_dir, project_git, project_git_bytes, repository_git,
    run_git_bytes_allowing,
};
use std::{
    fs,
    path::{Path, PathBuf},
};

pub(crate) fn scope_contains(path: &Path, scope: &Path) -> bool {
    if path.starts_with(scope) {
        return true;
    }
    let key = |value: &Path| {
        if value.is_absolute() {
            crate::path_identity::path_key(value)
        } else {
            crate::path_identity::lexical_key(value)
        }
    };
    Path::new(&key(path)).starts_with(Path::new(&key(scope)))
}

/// Compare relative paths using the case behavior of their owning filesystem.
/// Callers with only serialized relative names use `scope_contains` and retain
/// exact POSIX spelling rather than guessing that every macOS volume folds case.
pub(crate) fn scope_contains_at(root: &Path, path: &Path, scope: &Path) -> bool {
    if path.is_absolute() || scope.is_absolute() {
        return scope_contains(path, scope);
    }
    if path.starts_with(scope) {
        return true;
    }
    if !cfg!(target_os = "macos") {
        return Path::new(&crate::path_identity::lexical_key(path))
            .starts_with(Path::new(&crate::path_identity::lexical_key(scope)));
    }
    #[cfg(target_os = "macos")]
    {
        let insensitive = crate::path_identity::case_insensitive_volume(root);
        let normalize = |value: &Path| -> PathBuf {
            let mut out = PathBuf::new();
            for component in value.components() {
                match component {
                    std::path::Component::CurDir => {}
                    std::path::Component::Normal(part) => {
                        out.push(crate::path_identity::macos_fold_component(
                            &part.to_string_lossy(),
                            insensitive,
                        ));
                    }
                    other => out.push(other.as_os_str()),
                }
            }
            out
        };
        return normalize(path).starts_with(normalize(scope));
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = root;
        false
    }
}

pub(crate) fn validate_scope_layout_at(
    root: &Path,
    scopes: &[PathBuf],
    caches: &[PathBuf],
) -> Result<(), String> {
    for (index, scope) in scopes.iter().enumerate() {
        if scopes[..index].iter().any(|other| {
            scope_contains_at(root, scope, other) || scope_contains_at(root, other, scope)
        }) {
            return Err(format!(
                "Overlapping environment scopes on this filesystem: {}",
                scope.display()
            ));
        }
    }
    for (index, cache) in caches.iter().enumerate() {
        if caches[..index].iter().any(|other| {
            scope_contains_at(root, cache, other) || scope_contains_at(root, other, cache)
        }) {
            return Err(format!(
                "Overlapping environment caches on this filesystem: {}",
                cache.display()
            ));
        }
        for scope in scopes {
            let inside = scope_contains_at(root, cache, scope);
            let contains = scope_contains_at(root, scope, cache);
            if (inside || contains) && !(inside && !contains) {
                return Err(format!(
                    "Environment cache must be strictly nested inside a managed scope on this filesystem: {}",
                    cache.display()
                ));
            }
        }
    }
    Ok(())
}

/// Rebuildable tool caches, not installed dependencies or runnable output.
/// A directory name does not prove that a manifest/registry can reproduce its
/// bytes. node_modules, .next, .nuxt, dist/build/out/zig-out and
/// standalone bytecode therefore follow the ordinary project Git channel,
/// including ignored files, while strictly internal cache subtrees (such as
/// `node_modules/.cache`, `node_modules/.vite*`, `.next/cache`, `.nuxt/cache`,
/// `.angular/cache`, `.vitepress/cache`, `.vuepress/.cache`, `.nx/cache`) are
/// excluded. Tracked cache files still override this exclusion policy.
pub(crate) const GENERATED_ARTIFACT_DIRS: &[&str] = &[
    // Python
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".hypothesis",
    ".pytype",
    ".pyre",
    ".ipynb_checkpoints",
    ".webassets-cache",
    ".dmypy.json",
    // JavaScript / TypeScript / Frontend
    ".turbo",
    ".parcel-cache",
    ".vite",
    ".vitest",
    ".eslintcache",
    ".stylelintcache",
    ".prettiercache",
    ".sass-cache",
    ".rpt2_cache",
    ".rts2_cache_cjs",
    ".rts2_cache_es",
    ".rts2_cache_umd",
    ".fusebox",
    ".grunt",
    ".nyc_output",
    ".nx-cache",
    // JVM (Gradle / Kotlin / Scala)
    ".gradle",
    ".gradletasknamecache",
    ".kotlin",
    ".metals",
    ".bloop",
    // Zig (outputs live in `zig-out/`, which stays collected)
    ".zig-cache",
    "zig-cache",
    // PHP
    ".phpunit.result.cache",
    ".phpunit.cache",
    ".php-cs-fixer.cache",
    ".deptrac.cache",
    ".twig-cs-fixer.cache",
    // Ruby / Jekyll
    ".jekyll-cache",
    ".jekyll-metadata",
    // C / C++ / Swift
    ".ccls-cache",
    ".ccache",
    ".index-build",
    // C# / .NET / Visual Studio
    ".vs",
    "_ReSharper.Caches",
    "ipch",
];
/// Strictly internal tool cache directories scoped under a parent directory
/// whose other contents remain ordinary project files.
pub(crate) const GENERATED_ARTIFACT_SCOPED_DIRS: &[(&str, &str)] = &[
    ("node_modules", ".cache"),
    ("node_modules", ".vite"),
    (".next", "cache"),
    (".nuxt", "cache"),
    (".angular", "cache"),
    (".vitepress", "cache"),
    (".vuepress", ".cache"),
    (".vuepress", ".temp"),
    (".nx", "cache"),
    (".nx", "workspace-data"),
    (".cache", "clangd"),
];
/// Scoped directory-name prefixes for tools that isolate multiple cache
/// directories under `node_modules` (for example Vite's `node_modules/.vite-*`).
const GENERATED_ARTIFACT_SCOPED_PREFIXES: &[(&str, &str)] = &[("node_modules", ".vite-")];
/// Strictly internal compiler/build cache entries nested anywhere beneath a
/// Cargo `target` directory (including target triples like
/// `target/aarch64-apple-darwin/debug/...`). Runnable top-level binaries and
/// `doc/` remain ordinary project files; intermediate crate outputs (`deps/`,
/// `build/`), scratch directories (`tmp/`), lock/info files and `CACHEDIR.TAG`
/// are rebuildable Cargo caches.
const CARGO_TARGET_CACHE_ENTRIES: &[&str] = &[
    ".fingerprint",
    "incremental",
    "deps",
    "build",
    "tmp",
    "CACHEDIR.TAG",
    ".rustc_info.json",
    ".cargo-lock",
    ".cargo-build-lock",
    ".cargo-artifact-lock",
];
/// Compiler intermediate metadata/object suffixes nested beneath a Cargo
/// `target` directory (for example `target/debug/app.d` or
/// `target/debug/examples/libfoo-*.rmeta`).
const CARGO_TARGET_CACHE_SUFFIXES: &[&str] = &[".d", ".rmeta", ".rlib", ".rcgu.o"];
/// Incremental compiler state. Standalone .pyc/.pyo can be the only executable
/// module distribution; only bytecode beneath __pycache__ is a disposable cache.
pub(crate) const GENERATED_ARTIFACT_SUFFIXES: &[&str] = &[".tsbuildinfo"];

/// True when any path component names a Cargo `target` directory
/// (case-insensitive). Used to gate `.gitignore` consultation to `target/`
/// subtrees without touching ordinary project directories.
pub(crate) fn is_under_target_dir(relative: &Path) -> bool {
    relative.components().any(|part| {
        matches!(
            part,
            std::path::Component::Normal(raw) if raw.to_string_lossy().eq_ignore_ascii_case("target")
        )
    })
}

/// If `relative` lies at or beneath a `target` directory component, return
/// `(target_prefix_portable, has_descendant)`.
fn target_dir_prefix(relative: &Path) -> Option<(String, bool)> {
    let mut prefix = Vec::new();
    let mut found = false;
    let mut has_descendant = false;
    for part in relative.components() {
        let std::path::Component::Normal(raw) = part else {
            continue;
        };
        if found {
            has_descendant = true;
            break;
        }
        let name = raw.to_string_lossy();
        prefix.push(name.into_owned());
        if prefix
            .last()
            .is_some_and(|segment| segment.eq_ignore_ascii_case("target"))
        {
            found = true;
        }
    }
    found.then(|| (prefix.join("/"), has_descendant))
}

/// True when a path names a rebuildable cache, not a dependency/runtime artifact.
pub(crate) fn is_generated_artifact(relative: &Path) -> bool {
    let mut prev_normal: Option<std::borrow::Cow<'_, str>> = None;
    let mut under_target = false;
    for part in relative.components() {
        let std::path::Component::Normal(raw) = part else {
            prev_normal = None;
            continue;
        };
        let name = raw.to_string_lossy();
        let first = name.as_bytes().first().copied().unwrap_or_default();
        if matches!(first, b'.' | b'_' | b'z' | b'Z' | b'i' | b'I')
            && GENERATED_ARTIFACT_DIRS
                .iter()
                .any(|dir| name.eq_ignore_ascii_case(dir))
        {
            return true;
        }
        if under_target
            && matches!(
                first,
                b'.' | b'i' | b'I' | b'd' | b'D' | b'b' | b'B' | b't' | b'T' | b'c' | b'C'
            )
            && CARGO_TARGET_CACHE_ENTRIES
                .iter()
                .any(|entry| name.eq_ignore_ascii_case(entry))
        {
            return true;
        }
        if let Some(prev) = prev_normal.as_deref() {
            let prev_first = prev.as_bytes().first().copied().unwrap_or_default();
            if matches!(prev_first, b'.' | b'n' | b'N')
                && (GENERATED_ARTIFACT_SCOPED_DIRS
                    .iter()
                    .any(|(parent, child)| {
                        prev.eq_ignore_ascii_case(parent) && name.eq_ignore_ascii_case(child)
                    })
                    || GENERATED_ARTIFACT_SCOPED_PREFIXES
                        .iter()
                        .any(|(parent, prefix)| {
                            prev.eq_ignore_ascii_case(parent)
                                && name
                                    .get(..prefix.len())
                                    .is_some_and(|head| head.eq_ignore_ascii_case(prefix))
                        }))
            {
                return true;
            }
        }
        if !under_target && matches!(first, b't' | b'T') && name.eq_ignore_ascii_case("target") {
            under_target = true;
        }
        prev_normal = Some(name);
    }
    relative.file_name().is_some_and(|name| {
        let name = name.to_string_lossy();
        let matches_suffix = |suffix: &str| {
            name.get(name.len().saturating_sub(suffix.len())..)
                .is_some_and(|tail| tail.eq_ignore_ascii_case(suffix))
        };
        GENERATED_ARTIFACT_SUFFIXES
            .iter()
            .copied()
            .any(matches_suffix)
            || (under_target
                && CARGO_TARGET_CACHE_SUFFIXES
                    .iter()
                    .copied()
                    .any(matches_suffix))
    })
}

/// Return the subset of `paths` that match the project's own Git ignore rules
/// (`.gitignore`, `.git/info/exclude`, global excludes) without filtering out
/// tracked files yet so callers that also check tracked generated artifacts
/// only invoke `git ls-files` once. Plain folders (without `.git`) or
/// unreadable repositories return an empty set so display filtering never
/// fails closed.
pub(crate) fn project_ignored_paths_raw(
    cwd: &Path,
    paths: &[&str],
) -> std::collections::HashSet<String> {
    if paths.is_empty() || fs::symlink_metadata(cwd.join(".git")).is_err() {
        return Default::default();
    }
    let mut stdin = Vec::new();
    for path in paths {
        if path.is_empty() || path.contains('\0') {
            continue;
        }
        let candidate = Path::new(path);
        if candidate.is_absolute()
            || candidate.components().any(|part| {
                !matches!(part, std::path::Component::Normal(_)) || part.as_os_str() == ".git"
            })
        {
            continue;
        }
        stdin.extend_from_slice(path.as_bytes());
        stdin.push(0);
    }
    if stdin.is_empty() {
        return Default::default();
    }
    let Ok((output, _)) = run_git_bytes_allowing(
        cwd,
        &["check-ignore", "--stdin", "-z", "--no-index"],
        None,
        Some(&stdin),
        true,
        &[1],
    ) else {
        return Default::default();
    };
    output
        .split(|byte| *byte == 0)
        .filter(|entry| !entry.is_empty())
        .filter_map(|entry| std::str::from_utf8(entry).ok())
        .map(str::to_owned)
        .collect()
}

/// The project's own Git-tracked paths (never the force-collected graph index).
/// A plain folder has no project Git, so its tracked set is empty.
pub(crate) fn project_tracked_paths(root: &Path) -> std::collections::BTreeSet<String> {
    if fs::symlink_metadata(root.join(".git")).is_err() {
        return Default::default();
    }
    project_git(root, &["ls-files", "-z", "--cached"])
        .ok()
        .map(|raw| {
            raw.split('\0')
                .filter(|name| !name.is_empty())
                .map(|name| name.replace('\\', "/"))
                .collect()
        })
        .unwrap_or_default()
}

/// With precomposition disabled, `ls-files --cached --others` can list
/// both an index name and its decomposed on-disk spelling as "untracked".
/// Keep the disk spelling for live views. Normalization only finds candidates:
/// require both regular files to resolve to the same entry without child links.
#[cfg(target_os = "macos")]
pub(crate) fn macos_git_aliases<'a>(
    root: &Path,
    names: impl Iterator<Item = &'a str>,
) -> std::collections::HashMap<&'a str, &'a str> {
    use std::collections::HashMap;
    let mut seen = HashMap::new();
    let mut aliases = HashMap::new();
    let resolve = |name: &str| {
        crate::path_safety::real_child_path(root, &root.join(name), true).ok().flatten()
    };
    for name in names.filter(|name| !name.is_ascii()) {
        let previous = seen.entry(crate::path_identity::macos_nfd(name)).or_insert(name);
        if *previous == name {
            continue;
        }
        let Some(path) = resolve(name) else { continue };
        if resolve(previous).as_ref() != Some(&path) {
            continue;
        }
        if path.ends_with(name) {
            aliases.insert(*previous, name);
            *previous = name;
        } else if path.ends_with(*previous) {
            aliases.insert(name, *previous);
        }
    }
    aliases
}

pub(crate) fn tracked_path_matches(
    root: Option<&Path>,
    tracked: &std::collections::BTreeSet<String>,
    relative: &str,
) -> bool {
    if tracked.contains(relative) {
        return true;
    }
    #[cfg(target_os = "macos")]
    {
        let insensitive = root.is_some_and(crate::path_identity::case_insensitive_volume);
        if !insensitive && relative.is_ascii() {
            return false;
        }
        let target = Path::new(relative);
        return tracked.iter().any(|candidate| {
            if candidate.is_ascii() && relative.is_ascii() {
                insensitive && candidate.eq_ignore_ascii_case(relative)
            } else {
                crate::path_identity::macos_equivalent_path(
                    Path::new(candidate),
                    target,
                    insensitive,
                )
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = root;
        false
    }
}

fn resolved_existing_path(path: &Path) -> Option<PathBuf> {
    let canonical = path.canonicalize().ok()?;
    #[cfg(target_os = "macos")]
    {
        Some(crate::path_identity::actual_path(&canonical).unwrap_or(canonical))
    }
    #[cfg(not(target_os = "macos"))]
    Some(canonical)
}

#[cfg(target_os = "macos")]
pub(crate) fn resolve_disk_relative(root: &Path, relative: &Path) -> Option<String> {
    let insensitive = crate::path_identity::case_insensitive_volume(root);
    let mut dir = root.to_path_buf();
    let mut resolved = PathBuf::new();
    for component in relative.components() {
        let std::path::Component::Normal(part) = component else {
            return None;
        };
        if !resolved.as_os_str().is_empty() {
            let metadata = fs::symlink_metadata(&dir).ok()?;
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return None;
            }
        }
        let wanted = part.to_string_lossy();
        let wanted_folded = crate::path_identity::macos_fold_component(&wanted, insensitive);
        let mut matched: Option<std::ffi::OsString> = None;
        for item in fs::read_dir(&dir).ok()?.flatten() {
            let name = item.file_name();
            if name == part {
                matched = Some(name);
                break;
            }
            if matched.is_none()
                && crate::path_identity::macos_fold_component(
                    &name.to_string_lossy(),
                    insensitive,
                ) == wanted_folded
            {
                matched = Some(name);
            }
        }
        let actual_name = matched?;
        dir.push(&actual_name);
        resolved.push(actual_name);
    }
    resolved.to_str().map(str::to_owned)
}

/// One collection-boundary decision shared by every snapshot/scan/copy path.
/// Managed environment/cache scopes are always excluded. A generated artifact
/// is excluded only when the project's own Git does not track it, so committed
/// dependencies, build output or bytecode stay authored project content.
#[cfg(test)]
pub(crate) fn collection_excluded(
    relative: &Path,
    tracked: &std::collections::BTreeSet<String>,
    exclusions: &[String],
) -> bool {
    collection_excluded_inner(None, relative, tracked, exclusions)
}

pub(crate) struct TrackedPathIndex<'a> {
    root: &'a Path,
    has_project_git: bool,
    exact: &'a std::collections::BTreeSet<String>,
    #[cfg(target_os = "macos")]
    case_insensitive: bool,
    #[cfg(target_os = "macos")]
    folded: std::cell::OnceCell<std::collections::HashSet<String>>,
    generated_dirs: std::cell::OnceCell<std::collections::HashSet<String>>,
    #[cfg(target_os = "macos")]
    folded_generated_dirs: std::cell::OnceCell<std::collections::HashSet<String>>,
    ignored_target_cache: std::cell::RefCell<std::collections::HashMap<String, bool>>,
    nested_git_prefix_cache: std::cell::RefCell<std::collections::HashMap<String, bool>>,
    disk_ignored_targets: std::cell::OnceCell<std::collections::HashSet<String>>,
}

impl<'a> TrackedPathIndex<'a> {
    pub(crate) fn new(root: &'a Path, exact: &'a std::collections::BTreeSet<String>) -> Self {
        Self {
            root,
            has_project_git: fs::symlink_metadata(root.join(".git")).is_ok(),
            exact,
            #[cfg(target_os = "macos")]
            case_insensitive: crate::path_identity::case_insensitive_volume(root),
            #[cfg(target_os = "macos")]
            folded: std::cell::OnceCell::new(),
            generated_dirs: std::cell::OnceCell::new(),
            #[cfg(target_os = "macos")]
            folded_generated_dirs: std::cell::OnceCell::new(),
            ignored_target_cache: std::cell::RefCell::new(std::collections::HashMap::new()),
            nested_git_prefix_cache: std::cell::RefCell::new(std::collections::HashMap::new()),
            disk_ignored_targets: std::cell::OnceCell::new(),
        }
    }

    fn has_nested_git_ancestor(&self, target_prefix: &str) -> bool {
        if let Some(&cached) = self.nested_git_prefix_cache.borrow().get(target_prefix) {
            return cached;
        }
        let mut nested = false;
        let mut cursor = 0;
        while let Some(slash) = target_prefix[cursor..].find('/') {
            let ancestor = &target_prefix[..cursor + slash];
            // A proper directory prefix present in `git ls-files --cached` is
            // a submodule gitlink; an untracked nested repo has its own `.git`.
            if self.matches(ancestor)
                || fs::symlink_metadata(self.root.join(ancestor).join(".git")).is_ok()
            {
                nested = true;
                break;
            }
            cursor += slash + 1;
        }
        self.nested_git_prefix_cache
            .borrow_mut()
            .insert(target_prefix.to_string(), nested);
        nested
    }

    fn check_project_ignored(&self, query: &str) -> bool {
        if let Some(&cached) = self.ignored_target_cache.borrow().get(query) {
            return cached;
        }
        let ignored = project_ignored_paths_raw(self.root, &[query]).contains(query);
        self.ignored_target_cache
            .borrow_mut()
            .insert(query.to_string(), ignored);
        ignored
    }

    fn disk_ignored_target_matches(&self, portable: &str) -> bool {
        let entries = self.disk_ignored_targets.get_or_init(|| {
            ignored_target_entries(self.root)
                .into_iter()
                .map(|entry| {
                    #[cfg(target_os = "macos")]
                    if self.case_insensitive || !entry.is_ascii() {
                        return crate::path_identity::fold_relative_path(
                            &entry,
                            self.case_insensitive,
                        );
                    }
                    entry
                })
                .collect()
        });
        if entries.is_empty() {
            return false;
        }
        #[cfg(target_os = "macos")]
        let normalized = if self.case_insensitive || !portable.is_ascii() {
            std::borrow::Cow::Owned(crate::path_identity::fold_relative_path(
                portable,
                self.case_insensitive,
            ))
        } else {
            std::borrow::Cow::Borrowed(portable)
        };
        #[cfg(not(target_os = "macos"))]
        let normalized = std::borrow::Cow::Borrowed(portable);
        let mut candidate: &str = normalized.as_ref();
        loop {
            if entries.contains(candidate) {
                return true;
            }
            let Some((parent, _)) = candidate.rsplit_once('/') else {
                return false;
            };
            candidate = parent;
        }
    }

    /// True when `relative` lives under a `target/` directory that matches the
    /// project's own Git ignore rules (`.gitignore`, `.git/info/exclude`, etc.).
    /// Fast-returns `false` for all paths outside `target/` and plain folders
    /// without `.git`. Callers check `self.matches(...)` separately so
    /// project-tracked files always remain collected.
    pub(crate) fn is_ignored_target(&self, relative: &Path, is_dir_hint: Option<bool>) -> bool {
        if !self.has_project_git {
            return false;
        }
        let Some((target_prefix, has_descendant)) = target_dir_prefix(relative) else {
            return false;
        };
        // Parent `.gitignore` rules never apply inside a submodule or nested
        // Git repository (`git check-ignore --no-index` does not stop at
        // nested `.git` boundaries).
        if self.has_nested_git_ancestor(&target_prefix) {
            return false;
        }
        if has_descendant {
            let portable = relative
                .components()
                .filter_map(|part| match part {
                    std::path::Component::Normal(raw) => Some(raw.to_string_lossy().into_owned()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("/");
            // Check enclosing directories progressively from `target/` down to
            // the immediate parent, caching each directory once so rules like
            // `target/` or `target/debug/` short-circuit every descendant with
            // zero per-file subprocesses.
            let mut cursor = target_prefix.len();
            loop {
                let dir_query = format!("{}/", &portable[..cursor]);
                if self.check_project_ignored(&dir_query) {
                    return true;
                }
                let rest = &portable[cursor..];
                let Some(next_rel) = rest.strip_prefix('/') else {
                    break;
                };
                let Some(slash) = next_rel.find('/') else {
                    break;
                };
                cursor += 1 + slash;
            }
            let disk_meta = fs::symlink_metadata(self.root.join(relative)).ok();
            let is_dir = is_dir_hint.unwrap_or_else(|| {
                disk_meta
                    .as_ref()
                    .is_some_and(|meta| meta.is_dir() && !crate::workspace_symlinks::is_link(meta))
            });
            // For untracked non-directory files present on disk when no
            // enclosing directory is ignored (for example a non-ignored
            // `target/doc/` tree), consult one cached `git ls-files --others
            // --ignored --exclude-standard --directory` index instead of
            // spawning one `git check-ignore` subprocess per file.
            if !is_dir && disk_meta.is_some() && !self.matches(&portable) {
                return self.disk_ignored_target_matches(&portable);
            }
            let query = if is_dir {
                format!("{portable}/")
            } else {
                portable
            };
            return self.check_project_ignored(&query);
        }
        let is_dir = is_dir_hint.unwrap_or_else(|| {
            fs::symlink_metadata(self.root.join(relative))
                .is_ok_and(|meta| meta.is_dir() && !crate::workspace_symlinks::is_link(&meta))
        });
        let query = if is_dir {
            format!("{target_prefix}/")
        } else {
            target_prefix
        };
        self.check_project_ignored(&query)
    }

    pub(crate) fn matches(&self, relative: &str) -> bool {
        if self.exact.contains(relative) {
            return true;
        }
        #[cfg(target_os = "macos")]
        {
            if !self.case_insensitive && relative.is_ascii() {
                return false;
            }
            let folded = self.folded.get_or_init(|| {
                self.exact
                    .iter()
                    .map(|entry| {
                        crate::path_identity::fold_relative_path(entry, self.case_insensitive)
                    })
                    .collect()
            });
            return folded.contains(&crate::path_identity::fold_relative_path(
                relative,
                self.case_insensitive,
            ));
        }
        #[cfg(not(target_os = "macos"))]
        false
    }

    /// True when at least one project-tracked file lives inside `relative`
    /// under an excluded generated-artifact or reserved Pi^n runtime
    /// directory (e.g. `__pycache__/tracked.pyc` or `.pi-n/tracked.txt`),
    /// so directory traversal must descend into it instead of pruning the
    /// entire directory.
    pub(crate) fn has_tracked_generated_descendant(&self, relative: &str) -> bool {
        let dirs = self.generated_dirs.get_or_init(|| {
            let mut set = std::collections::HashSet::new();
            for entry in self.exact {
                let path = Path::new(entry);
                if is_generated_artifact(path)
                    || is_reserved_pi_n_runtime_path(path)
                    || is_under_target_dir(path)
                {
                    let mut parent = path.parent();
                    while let Some(dir) = parent.filter(|p| !p.as_os_str().is_empty()) {
                        set.insert(dir.to_string_lossy().replace('\\', "/"));
                        parent = dir.parent();
                    }
                }
            }
            set
        });
        if dirs.is_empty() {
            return false;
        }
        if dirs.contains(relative) {
            return true;
        }
        #[cfg(target_os = "macos")]
        {
            if !self.case_insensitive && relative.is_ascii() {
                return false;
            }
            let folded = self.folded_generated_dirs.get_or_init(|| {
                dirs.iter()
                    .map(|dir| crate::path_identity::fold_relative_path(dir, self.case_insensitive))
                    .collect()
            });
            return folded.contains(&crate::path_identity::fold_relative_path(
                relative,
                self.case_insensitive,
            ));
        }
        #[cfg(not(target_os = "macos"))]
        false
    }
}

/// Pi^n-owned runtime directories and in-flight publish temp files that may
/// coexist inside a checkout (for example a dev backend writing `.pi-n/events.sqlite*`
/// while a packaged desktop app runs against the same repository). Ordinary
/// project files such as `.pi-n-project.json` or `.pi-n-project/config`
/// remain collected.
pub(crate) fn is_reserved_pi_n_runtime_path(relative: &Path) -> bool {
    if relative
        .file_name()
        .and_then(|name| name.to_str())
        .and_then(|name| name.strip_prefix(".pi-n-publish-"))
        .and_then(|name| name.strip_suffix(".tmp"))
        .is_some_and(|id| id.len() == 16 && id.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return true;
    }
    relative.components().any(|component| match component {
        std::path::Component::Normal(raw) => {
            let name = raw.to_string_lossy();
            name.eq_ignore_ascii_case(".pi-n")
                || name.eq_ignore_ascii_case(".pi-n-worktrees")
                || name.eq_ignore_ascii_case(".pi-n-workspaces")
                || name.eq_ignore_ascii_case(".pi-n-state")
        }
        _ => false,
    })
}

pub(crate) fn is_host_metadata_path(relative: &Path) -> bool {
    cfg!(target_os = "macos")
        && relative.file_name().is_some_and(|name| {
            let name = name.to_string_lossy();
            name.eq_ignore_ascii_case(".DS_Store") || name.starts_with("._")
        })
}

pub(crate) fn collection_excluded_with_index(
    root: &Path,
    relative: &Path,
    tracked: &TrackedPathIndex<'_>,
    exclusions: &[String],
) -> bool {
    collection_excluded_with_index_hint(root, relative, tracked, exclusions, None)
}

pub(crate) fn collection_excluded_with_index_hint(
    root: &Path,
    relative: &Path,
    tracked: &TrackedPathIndex<'_>,
    exclusions: &[String],
    is_dir_hint: Option<bool>,
) -> bool {
    if exclusions
        .iter()
        .any(|scope| scope_contains_at(root, relative, Path::new(scope)))
    {
        return true;
    }
    // Most entries are ordinary project files. Check cheap name/path predicates
    // before allocating a normalized path and querying the tracked set.
    let reserved = is_reserved_pi_n_runtime_path(relative);
    let host_meta = is_host_metadata_path(relative);
    let generated = !reserved
        && !host_meta
        && (is_generated_artifact(relative) || tracked.is_ignored_target(relative, is_dir_hint));
    if !reserved && !host_meta && !generated {
        return false;
    }
    let portable = relative.to_string_lossy().replace('\\', "/");
    if tracked.matches(&portable) {
        return false;
    }
    if host_meta {
        return true;
    }
    !tracked.has_tracked_generated_descendant(&portable)
}

#[cfg(test)]
fn tracked_has_descendant(
    root: Option<&Path>,
    tracked: &std::collections::BTreeSet<String>,
    relative: &str,
) -> bool {
    let prefix = format!("{}/", relative.trim_end_matches('/'));
    if tracked
        .range(prefix.clone()..)
        .next()
        .is_some_and(|candidate| candidate.starts_with(&prefix))
    {
        return true;
    }
    #[cfg(target_os = "macos")]
    {
        let insensitive = root.is_some_and(crate::path_identity::case_insensitive_volume);
        if !insensitive && relative.is_ascii() {
            return false;
        }
        let target_folded = format!(
            "{}/",
            crate::path_identity::fold_relative_path(relative.trim_end_matches('/'), insensitive)
        );
        return tracked.iter().any(|candidate| {
            crate::path_identity::fold_relative_path(candidate, insensitive)
                .starts_with(&target_folded)
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = root;
        false
    }
}

#[cfg(test)]
fn collection_excluded_inner(
    root: Option<&Path>,
    relative: &Path,
    tracked: &std::collections::BTreeSet<String>,
    exclusions: &[String],
) -> bool {
    // Other Runs may capture the source while an adjacent copy or another
    // Pi^n instance's `.pi-n/` runtime store is live. As with generated
    // artifacts, an explicitly tracked project file wins over the reserved-name
    // convention.
    if exclusions.iter().any(|scope| {
        root.map_or_else(
            || scope_contains(relative, Path::new(scope)),
            |root| scope_contains_at(root, relative, Path::new(scope)),
        )
    }) {
        return true;
    }
    let reserved = is_reserved_pi_n_runtime_path(relative);
    let host_meta = is_host_metadata_path(relative);
    let generated = !reserved && !host_meta && is_generated_artifact(relative);
    if !reserved && !host_meta && !generated {
        return false;
    }
    let portable = relative.to_string_lossy().replace('\\', "/");
    if tracked_path_matches(root, tracked, &portable) {
        return false;
    }
    if host_meta {
        return true;
    }
    !tracked_has_descendant(root, tracked, &portable)
}

/// Git pathspecs that exclude generated artifacts from a forced `git add` or
/// from a live untracked-file listing.
pub(crate) fn generated_artifact_pathspecs() -> Vec<String> {
    let mut specs = Vec::new();
    for dir in GENERATED_ARTIFACT_DIRS {
        specs.push(format!(":(exclude,glob,icase)**/{dir}"));
        specs.push(format!(":(exclude,glob,icase)**/{dir}/**"));
    }
    for (parent, child) in GENERATED_ARTIFACT_SCOPED_DIRS {
        specs.push(format!(":(exclude,glob,icase)**/{parent}/{child}"));
        specs.push(format!(":(exclude,glob,icase)**/{parent}/{child}/**"));
    }
    for (parent, prefix) in GENERATED_ARTIFACT_SCOPED_PREFIXES {
        specs.push(format!(":(exclude,glob,icase)**/{parent}/{prefix}*"));
        specs.push(format!(":(exclude,glob,icase)**/{parent}/{prefix}*/**"));
    }
    for entry in CARGO_TARGET_CACHE_ENTRIES {
        specs.push(format!(":(exclude,glob,icase)**/target/**/{entry}"));
        specs.push(format!(":(exclude,glob,icase)**/target/**/{entry}/**"));
    }
    for suffix in CARGO_TARGET_CACHE_SUFFIXES {
        specs.push(format!(":(exclude,glob,icase)**/target/**/*{suffix}"));
    }
    for suffix in GENERATED_ARTIFACT_SUFFIXES {
        specs.push(format!(":(exclude,glob,icase)**/*{suffix}"));
    }
    specs
}

/// Return untracked paths/directories under `target/` that match the project's
/// `.gitignore` rules, using a single `--directory`-collapsed `git ls-files`
/// query so Cargo build outputs are excluded from forced `git add` and status
/// scans without traversing into large `node_modules/` or `target/` trees.
pub(crate) fn ignored_target_entries(path: &Path) -> Vec<String> {
    if fs::symlink_metadata(path.join(".git")).is_err() {
        return Vec::new();
    }
    let Ok(bytes) = project_git_bytes(
        path,
        &[
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
            "-z",
        ],
        None,
    ) else {
        return Vec::new();
    };
    bytes
        .split(|byte| *byte == 0)
        .filter(|entry| !entry.is_empty())
        .filter_map(|entry| std::str::from_utf8(entry).ok())
        .map(|entry| entry.trim_end_matches('/'))
        .filter(|entry| !entry.is_empty() && is_under_target_dir(Path::new(entry)))
        .map(str::to_owned)
        .collect()
}

pub(crate) fn ignored_target_pathspecs(path: &Path) -> Vec<String> {
    ignored_target_entries(path)
        .into_iter()
        .map(|entry| format!(":(exclude,literal){entry}"))
        .collect()
}

pub(crate) fn scoped_args_at(path: &Path, base: &[&str], exclusions: &[String]) -> Vec<String> {
    let mut args: Vec<String> = base.iter().map(|s| s.to_string()).collect();
    if !exclusions.is_empty() {
        args.extend(["--".into(), ".".into()]);
        for scope in exclusions {
            push_exclude_scope_specs(path, scope, &mut args);
        }
    }
    args
}

pub(crate) fn repository_status(path: &Path, exclusions: &[String]) -> Result<String, String> {
    // Graph source status compares the working tree against the host snapshot;
    // node workspaces resolve to their own Git view. The user's staged state is
    // preserved separately and is intentionally not part of Graph collection.
    let args = scoped_args_at(path, &["status", "--porcelain", "-z"], exclusions);
    let raw = repository_git(path, &args.iter().map(String::as_str).collect::<Vec<_>>())?;
    if crate::workspace_view::is_bound(path) {
        // Rebuildable caches are not collected, so do not enumerate them as
        // ignored files. Installed dependencies remain real project changes.
        let mut ignored_args = vec![
            "ls-files".to_string(),
            "--others".to_string(),
            "--ignored".to_string(),
            "--exclude-standard".to_string(),
            "-z".to_string(),
            "--".to_string(),
            ".".to_string(),
        ];
        ignored_args.extend(generated_artifact_pathspecs());
        ignored_args.extend(ignored_target_pathspecs(path));
        let ignored_args = ignored_args.iter().map(String::as_str).collect::<Vec<_>>();
        let ignored = git(path, &ignored_args)?;
        let tracked = project_tracked_paths(path);
        let tracked_index = TrackedPathIndex::new(path, &tracked);
        let mut status = raw;
        for name in ignored.split('\0').filter(|s| !s.is_empty()) {
            if status_path_excluded(name, Some(path), None, exclusions, &tracked)
                || (tracked_index.is_ignored_target(Path::new(name), None)
                    && !tracked_index.matches(&name.replace('\\', "/")))
            {
                continue;
            }
            status.push_str(&format!("!! {name}\0"));
        }
        return Ok(status);
    }
    let mut status = filtered_status(raw, path, exclusions);
    if !cfg!(target_os = "macos") {
        let mut args = scoped_args_at(
            path,
            &[
                "ls-files",
                "--others",
                "--ignored",
                "--exclude-standard",
                "-z",
            ],
            exclusions,
        );
        // Generated artifacts are not collected, so do not enumerate them.
        if exclusions.is_empty() {
            args.extend(["--".to_string(), ".".to_string()]);
        }
        args.extend(generated_artifact_pathspecs());
        args.extend(ignored_target_pathspecs(path));
        let ignored = repository_git(path, &args.iter().map(String::as_str).collect::<Vec<_>>())?;
        let ignored = ignored_host_metadata(&ignored, path, exclusions);
        if !ignored.is_empty() {
            if !status.is_empty() {
                status.push('\n');
            }
            status.push_str(&ignored);
        }
    }
    Ok(status)
}

/// Re-stage generated artifacts that the project's own Git tracks, which the
/// generated-artifact `git add` pathspecs would otherwise drop. Deletions are
/// recorded explicitly so a removed tracked artifact is not resurrected.
fn restore_tracked_generated(
    path: &Path,
    tracked: &std::collections::BTreeSet<String>,
    exclusions: &[String],
    local: bool,
) -> Result<(), String> {
    let generated: Vec<&String> = tracked
        .iter()
        .filter(|name| {
            // A tracked artifact inside a managed scope stays excluded: the
            // managed scope is runtime-owned even when the user committed it.
            (is_generated_artifact(Path::new(name)) || is_under_target_dir(Path::new(name)))
                && !exclusions
                    .iter()
                    .any(|scope| scope_contains_at(path, Path::new(name), Path::new(scope)))
        })
        .collect();
    if generated.is_empty() {
        return Ok(());
    }
    let mut present: Vec<String> = Vec::new();
    let mut missing: Vec<&str> = Vec::new();
    for name in generated {
        #[cfg(target_os = "macos")]
        {
            if let Some(disk_name) = resolve_disk_relative(path, Path::new(name.as_str())) {
                present.push(disk_name);
            } else {
                missing.push(name.as_str());
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            if fs::symlink_metadata(path.join(name)).is_ok() {
                present.push(name.to_string());
            } else {
                missing.push(name.as_str());
            }
        }
    }
    let run = |args: Vec<String>| -> Result<(), String> {
        let args = args.iter().map(String::as_str).collect::<Vec<_>>();
        if local {
            git(path, &args)
        } else {
            repository_git(path, &args)
        }
        .map(|_| ())
    };
    // Bound command-line length on Windows when a repository tracks many
    // generated artifacts.
    for chunk in present.chunks(100) {
        let mut args = vec!["add".to_string(), "-f".to_string(), "--".to_string()];
        args.extend(chunk.iter().cloned());
        run(args)?;
    }
    for chunk in missing.chunks(100) {
        let mut args = vec![
            "update-index".to_string(),
            "--force-remove".to_string(),
            "--".to_string(),
        ];
        args.extend(chunk.iter().map(|name| (*name).to_string()));
        run(args)?;
    }
    Ok(())
}

fn status_path_excluded(
    name: &str,
    root: Option<&Path>,
    data: Option<&Path>,
    exclusions: &[String],
    tracked: &std::collections::BTreeSet<String>,
) -> bool {
    if crate::path_identity::is_runtime_metadata_path(Path::new(name)) {
        return true;
    }
    if exclusions.iter().any(|scope| {
        root.map_or_else(
            || scope_contains(Path::new(name), Path::new(scope)),
            |root| scope_contains_at(root, Path::new(name), Path::new(scope)),
        )
    }) {
        return true;
    }
    if is_generated_artifact(Path::new(name))
        && !tracked_path_matches(root, tracked, &name.replace('\\', "/"))
    {
        return true;
    }
    root.zip(data).is_some_and(|(root, data)| {
        data.strip_prefix(root).ok().is_some_and(|relative| {
            let relative = relative.to_string_lossy().replace('\\', "/");
            !relative.is_empty() && scope_contains_at(root, Path::new(name), Path::new(&relative))
        })
    })
}

fn filtered_status(raw: String, root: &Path, exclusions: &[String]) -> String {
    filtered_status_for(raw, root, exclusions, cfg!(target_os = "macos"))
}

pub(super) fn filtered_status_for(raw: String, root: &Path, exclusions: &[String], macos: bool) -> String {
    if raw.is_empty() {
        return raw;
    }
    let tracked = project_tracked_paths(root);
    let tracked_index = TrackedPathIndex::new(root, &tracked);
    let root = resolved_existing_path(root);
    let data = resolved_existing_path(&data_root());
    let mut lines = Vec::new();
    let mut fields = raw.split('\0');
    while let Some(entry) = fields.next() {
        if entry.len() < 4 {
            continue;
        }
        let code = &entry[..2];
        let path = &entry[3..];
        // Generated artifacts and untracked gitignored Cargo `target/` outputs
        // are not collected, so an untracked one is not a collection-relevant
        // change and must not fail a cleanliness check.
        if (code == "??" || code == "!!")
            && (is_generated_artifact(Path::new(path))
                || tracked_index.is_ignored_target(Path::new(path), None))
        {
            continue;
        }
        let renamed = code.contains('R') || code.contains('C');
        // macOS treats Finder bookkeeping as host metadata. Elsewhere it is an
        // ordinary project file, but tracked edits remain visible on every host.
        if is_host_metadata_name(path) {
            if macos && (code == "??" || code == "!!") {
                continue;
            }
            if code == "!!"
                && status_path_excluded(
                    path,
                    root.as_deref(),
                    data.as_deref(),
                    exclusions,
                    &tracked,
                )
            {
                continue;
            }
        } else if code == "!!" {
            continue;
        }
        let mut line = format!("{code} {path}");
        if renamed {
            if let Some(original) = fields.next() {
                line.push_str(&format!(" -> {original}"));
            }
        }
        lines.push(line);
    }
    lines.join("\n")
}

pub(super) fn ignored_host_metadata(raw: &str, root: &Path, exclusions: &[String]) -> String {
    let tracked = project_tracked_paths(root);
    let root = resolved_existing_path(root);
    let data = resolved_existing_path(&data_root());
    raw.split('\0')
        .filter(|path| {
            !path.is_empty()
                && is_host_metadata_name(path)
                && !status_path_excluded(
                    path,
                    root.as_deref(),
                    data.as_deref(),
                    exclusions,
                    &tracked,
                )
        })
        .map(|path| format!("!! {path}"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// Host bookkeeping that macOS filters from dirty reports; other hosts still
/// force-collect it as ordinary project data.
fn is_host_metadata_name(relative: &str) -> bool {
    let relative = relative.trim_end_matches('/');
    let name = relative.rsplit('/').next().unwrap_or(relative);
    name.eq_ignore_ascii_case(".DS_Store") || name.starts_with("._")
}

/// macOS host bookkeeping is not project output. Windows keeps its existing
/// collection strategy because its metadata files are not part of this policy.
/// Tracked metadata remains in the snapshot: the caller re-adds exact paths.
pub(crate) fn is_host_metadata(relative: &str) -> bool {
    cfg!(target_os = "macos") && is_host_metadata_name(relative)
}

fn host_metadata_exclusions() -> Vec<String> {
    if !cfg!(target_os = "macos") {
        return Vec::new();
    }
    [
        ":(exclude,glob,icase).DS_Store",
        ":(exclude,glob,icase)**/.DS_Store",
        ":(exclude,glob)._*",
        ":(exclude,glob)**/._*",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect()
}

#[cfg(target_os = "macos")]
fn capture_tracked_host_metadata(
    path: &Path,
    exclusions: &[String],
    local: bool,
) -> Result<Vec<String>, String> {
    // The exclusion below also hides metadata the user explicitly tracked.
    // Capture paths already in the index before clearing/refreshing it, never
    // newly discovered files, while keeping managed scopes excluded.
    let run = |args: &[&str]| {
        if local {
            git(path, args)
        } else {
            repository_git(path, args)
        }
    };
    let tracked = run(&[
        "ls-files",
        "-z",
        "--",
        ":(glob,icase).DS_Store",
        ":(glob,icase)**/.DS_Store",
        ":(glob)._*",
        ":(glob)**/._*",
    ])?;
    let mut seen: std::collections::BTreeSet<String> = tracked
        .split('\0')
        .filter(|name| {
            !name.is_empty()
                && !crate::path_identity::is_runtime_metadata_path(Path::new(name))
                && !exclusions
                    .iter()
                    .any(|scope| scope_contains_at(path, Path::new(name), Path::new(scope)))
        })
        .map(str::to_owned)
        .collect();
    if !local && is_standard_git(path) {
        for name in project_tracked_paths(path) {
            if is_host_metadata(&name)
                && !crate::path_identity::is_runtime_metadata_path(Path::new(&name))
                && !exclusions
                    .iter()
                    .any(|scope| scope_contains_at(path, Path::new(&name), Path::new(scope)))
                && !tracked_path_matches(Some(path), &seen, &name)
            {
                seen.insert(name);
            }
        }
    }
    Ok(seen.into_iter().collect())
}

#[cfg(target_os = "macos")]
fn stage_tracked_host_metadata_list(
    path: &Path,
    tracked: &[String],
    local: bool,
) -> Result<(), String> {
    let run = |args: &[&str]| {
        if local {
            git(path, args)
        } else {
            repository_git(path, args)
        }
    };
    let present: Vec<String> = tracked
        .iter()
        .filter_map(|name| resolve_disk_relative(path, Path::new(name)))
        .collect();
    for chunk in present.chunks(100) {
        let mut args = vec!["add", "-f", "--"];
        args.extend(chunk.iter().map(String::as_str));
        run(&args)?;
    }
    Ok(())
}

pub(crate) fn raw_checkout_attributes(metadata: &Path) -> Result<(), String> {
    fs::create_dir_all(metadata.join("info")).map_err(|e| e.to_string())?;
    fs::write(
        metadata.join("info/attributes"),
        b"* -text -filter -ident -working-tree-encoding\n",
    )
    .map_err(|e| e.to_string())
}

/// Stage into the physical workspace's own Git index (or its hidden metadata),
/// never into a source shadow database keyed by that path.
pub(crate) fn stage_scoped_local(path: &Path, exclusions: &[String]) -> Result<(), String> {
    stage_scoped_impl(path, exclusions, true)
}

/// Remove managed environment/cache scopes from the index without touching the
/// working tree. A Merger that staged one itself must not leak it into the merge
/// commit, while the live files stay available to the environment.
pub(crate) fn unstage_scoped(path: &Path, exclusions: &[String]) -> Result<(), String> {
    if exclusions.is_empty() {
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        let matched = matched_tracked_scoped(path, exclusions)?;
        for chunk in matched.chunks(100) {
            let mut args = vec![
                "rm".to_string(),
                "--cached".to_string(),
                "--ignore-unmatch".to_string(),
                "-q".to_string(),
                "--".to_string(),
            ];
            args.extend(chunk.iter().map(|entry| format!(":(literal){entry}")));
            let args = args.iter().map(String::as_str).collect::<Vec<_>>();
            git(path, &args)?;
        }
        return Ok(());
    }
    #[cfg(not(target_os = "macos"))]
    {
        let mut args = vec![
            "rm".to_string(),
            "-r".to_string(),
            "--cached".to_string(),
            "--ignore-unmatch".to_string(),
            "-q".to_string(),
            "--".to_string(),
        ];
        args.extend(scope_pathspecs(exclusions));
        let args = args.iter().map(String::as_str).collect::<Vec<_>>();
        git(path, &args)?;
        Ok(())
    }
}

/// Whether the index currently tracks a managed environment/cache scope.
pub(crate) fn has_tracked_scoped(path: &Path, exclusions: &[String]) -> Result<bool, String> {
    if exclusions.is_empty() {
        return Ok(false);
    }
    #[cfg(target_os = "macos")]
    {
        return Ok(!matched_tracked_scoped(path, exclusions)?.is_empty());
    }
    #[cfg(not(target_os = "macos"))]
    {
        let mut args = vec!["ls-files".to_string(), "-z".to_string(), "--".to_string()];
        args.extend(scope_pathspecs(exclusions));
        let args = args.iter().map(String::as_str).collect::<Vec<_>>();
        Ok(!git(path, &args)?.trim_matches('\0').is_empty())
    }
}

#[cfg(target_os = "macos")]
fn matched_tracked_scoped(path: &Path, exclusions: &[String]) -> Result<Vec<String>, String> {
    let raw = git(path, &["ls-files", "-z"])?;
    Ok(raw
        .split('\0')
        .filter(|entry| {
            !entry.is_empty()
                && exclusions
                    .iter()
                    .any(|scope| scope_contains_at(path, Path::new(entry), Path::new(scope)))
        })
        .map(str::to_owned)
        .collect())
}

#[cfg(not(target_os = "macos"))]
fn scope_pathspecs(exclusions: &[String]) -> Vec<String> {
    exclusions
        .iter()
        .map(|scope| {
            let scope = scope.replace('\\', "/");
            if cfg!(windows) {
                format!(":(literal,icase){scope}")
            } else {
                format!(":(literal){scope}")
            }
        })
        .collect()
}

fn push_exclude_scope_specs(path: &Path, scope: &str, pathspecs: &mut Vec<String>) {
    let scope = scope.replace('\\', "/");
    let scope = scope.trim_end_matches('/');
    if scope.is_empty() {
        return;
    }
    let mut variants = Vec::new();
    let mut push_variant = |candidate: String| {
        if !variants.contains(&candidate) {
            variants.push(candidate);
        }
    };
    push_variant(scope.to_string());
    #[cfg(target_os = "macos")]
    {
        let insensitive = crate::path_identity::case_insensitive_volume(path);
        if !scope.is_ascii() {
            push_variant(crate::path_identity::macos_nfd(scope));
            push_variant(crate::path_identity::macos_nfc(scope));
        }
        if let Some(disk_rel) = resolve_disk_relative(path, Path::new(scope)) {
            push_variant(disk_rel.replace('\\', "/"));
        }
        for variant in variants {
            if insensitive {
                pathspecs.push(format!(":(exclude,literal,icase){variant}"));
            } else {
                pathspecs.push(format!(":(exclude,literal){variant}"));
            }
        }
        return;
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = path;
        for variant in variants {
            if cfg!(windows) {
                pathspecs.push(format!(":(exclude,literal,icase){variant}"));
            } else {
                pathspecs.push(format!(":(exclude,literal){variant}"));
            }
        }
    }
}

fn stage_scoped_impl(path: &Path, exclusions: &[String], local: bool) -> Result<(), String> {
    if crate::workspace_view::is_bound(path) {
        crate::workspace_view::stage_project_scoped(
            path,
            &private_git_dir(path).ok_or("Missing graph Git")?,
            exclusions,
        )
        .map_err(crate::source_error::SourceError::into_message)?;
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    let tracked_host_metadata = capture_tracked_host_metadata(path, exclusions, local)?;
    // Runtime deliberately overrides Git's ignore rules for project files:
    // every ordinary project file becomes part of the node/source Git snapshot.
    let mut pathspecs = vec![
        ":(exclude,glob).pi-n*".to_string(),
        ":(exclude,glob).pi-n*/**".to_string(),
        ":(exclude,glob)**/.pi-n*".to_string(),
        ":(exclude,glob)**/.pi-n*/**".to_string(),
    ];
    pathspecs.extend(host_metadata_exclusions());
    if let (Some(root), Some(data)) = (
        resolved_existing_path(path),
        resolved_existing_path(&data_root()),
    ) {
        if let Ok(relative) = data.strip_prefix(&root) {
            if !relative.as_os_str().is_empty() {
                let relative = relative.to_string_lossy().replace('\\', "/");
                push_exclude_scope_specs(path, &relative, &mut pathspecs);
                pathspecs.push(format!(":(exclude,glob){relative}/**"));
            }
        }
    }
    for scope in exclusions {
        push_exclude_scope_specs(path, scope, &mut pathspecs);
    }
    // Generated dependency/bytecode artifacts and untracked `.gitignore`-matched
    // Cargo `target/` outputs are not collected unless the project's own Git
    // tracks them (re-added after the add below).
    let tracked = project_tracked_paths(path);
    pathspecs.extend(generated_artifact_pathspecs());
    let ignored_targets = ignored_target_entries(path);
    pathspecs.extend(
        ignored_targets
            .iter()
            .map(|entry| format!(":(exclude,literal){entry}")),
    );
    let mut args = vec![
        "add".to_string(),
        "-f".to_string(),
        "-A".to_string(),
        "--".to_string(),
        ".".to_string(),
    ];
    args.extend(pathspecs);
    let args = args.iter().map(String::as_str).collect::<Vec<_>>();
    if local {
        #[cfg(target_os = "macos")]
        git(path, &["read-tree", "--empty"])?;
        git(path, &args)?;
        if !exclusions.is_empty() {
            // Even when an agent staged a managed scope itself, a node snapshot
            // must not carry it. Keep the live files and stage only their removal.
            unstage_scoped(path, exclusions)?;
        }
        if !ignored_targets.is_empty() {
            unstage_scoped(path, &ignored_targets)?;
        }
    } else {
        #[cfg(target_os = "macos")]
        repository_git(path, &["read-tree", "--empty"])?;
        repository_git(path, &args)?;
    }
    restore_tracked_generated(path, &tracked, exclusions, local)?;
    #[cfg(target_os = "macos")]
    stage_tracked_host_metadata_list(path, &tracked_host_metadata, local)?;
    Ok(())
}

pub(crate) fn copy_ordinary_files(
    source: &Path,
    destination: &Path,
    exclusions: &[String],
    runtime_data: &Path,
) -> Result<(), String> {
    let source = resolved_existing_path(source)
        .ok_or_else(|| format!("Cannot resolve source directory: {}", source.display()))?;
    let destination = resolved_existing_path(destination)
        .ok_or_else(|| format!("Cannot resolve destination directory: {}", destination.display()))?;
    let source_tracked = tracked_paths(&source)?;
    let destination_tracked = tracked_paths(&destination)?;
    let project_tracked = project_tracked_paths(&source);
    let project_tracked_index = TrackedPathIndex::new(&source, &project_tracked);
    let runtime_data = resolved_existing_path(runtime_data);
    // Pre-index destination tracked paths and their ancestors so the filter
    // checks overlap in O(depth) instead of O(N_files * N_tracked).
    #[cfg(target_os = "macos")]
    let dest_insensitive = crate::path_identity::case_insensitive_volume(&destination);
    let normalize_dest = |value: &Path| -> PathBuf {
        #[cfg(target_os = "macos")]
        {
            let mut out = PathBuf::new();
            for component in value.components() {
                match component {
                    std::path::Component::CurDir => {}
                    std::path::Component::Normal(part) => {
                        out.push(crate::path_identity::macos_fold_component(
                            &part.to_string_lossy(),
                            dest_insensitive,
                        ));
                    }
                    other => out.push(other.as_os_str()),
                }
            }
            out
        }
        #[cfg(not(target_os = "macos"))]
        {
            PathBuf::from(crate::path_identity::lexical_key(value))
        }
    };
    let mut dest_tracked_exact = std::collections::HashSet::with_capacity(destination_tracked.len());
    let mut dest_tracked_ancestors = std::collections::HashSet::with_capacity(destination_tracked.len());
    for tracked in &destination_tracked {
        let norm = normalize_dest(Path::new(tracked));
        let mut cursor: Option<&Path> = Some(norm.as_path());
        while let Some(prefix) = cursor.filter(|p| !p.as_os_str().is_empty()) {
            if !dest_tracked_ancestors.insert(prefix.to_path_buf()) {
                break;
            }
            cursor = prefix.parent();
        }
        dest_tracked_exact.insert(norm);
    }
    crate::native_copy::copy_tree(&source, &destination, |relative| {
        let Some(name) = relative.to_str().map(|name| {
            if cfg!(windows) {
                name.replace('\\', "/")
            } else {
                name.to_owned()
            }
        }) else {
            return false;
        };
        let norm_name = normalize_dest(Path::new(&name));
        let overlaps_dest_tracked = dest_tracked_ancestors.contains(&norm_name)
            || norm_name
                .ancestors()
                .skip(1)
                .any(|ancestor| !ancestor.as_os_str().is_empty() && dest_tracked_exact.contains(ancestor));
        crate::path_identity::is_runtime_metadata_path(relative)
            || tracked_path_matches(Some(&source), &source_tracked, &name)
            || ((is_generated_artifact(relative)
                || project_tracked_index.is_ignored_target(relative, None))
                && !project_tracked_index.matches(&name))
            || is_host_metadata(&name)
            || overlaps_dest_tracked
            || exclusions
                .iter()
                .any(|scope| scope_contains_at(&source, relative, Path::new(scope)))
            || runtime_data.as_ref().is_some_and(|data| {
                data != &source
                    && data
                        .strip_prefix(&source)
                        .ok()
                        .is_some_and(|data_rel| scope_contains_at(&source, relative, data_rel))
            })
    })
    .map_err(crate::source_error::SourceError::into_message)
}

fn tracked_paths(repository: &Path) -> Result<std::collections::BTreeSet<String>, String> {
    Ok(repository_git(repository, &["ls-files", "-z", "--cached"])?
        .split('\0')
        .filter(|name| !name.is_empty())
        .map(|name| {
            if cfg!(windows) {
                name.replace('\\', "/")
            } else {
                name.to_owned()
            }
        })
        .collect())
}
