use std::{
    env,
    path::{Path, PathBuf},
    process::Command,
};

fn git(root: &Path, args: &[&str]) -> Option<String> {
    let output = Command::new("git")
        .arg("--no-optional-locks")
        .args(args)
        .current_dir(root)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_COMMON_DIR")
        .output()
        .ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8(output.stdout).ok())
        .flatten()
}

fn watch(path: &Path) {
    println!("cargo:rerun-if-changed={}", path.display());
}

fn watch_git(root: &Path) {
    let dotgit = root.join(".git");
    if !dotgit.is_dir() {
        watch(&dotgit); // A worktree's pointer to its Git directory, not HEAD itself.
    }
    let head_ref = git(root, &["symbolic-ref", "--quiet", "HEAD"]);
    let head_ref = head_ref.as_deref().map(str::trim);
    let mut names = vec!["HEAD", "commondir"];
    if let Some(head_ref) = head_ref {
        names.extend([head_ref, "packed-refs"]);
    }
    // Ask Git which files are per-worktree and which live in the common dir.
    let mut args = vec!["rev-parse"];
    for name in &names {
        args.extend(["--git-path", name]);
    }
    if let Some(paths) = git(root, &args) {
        for (name, path) in names.into_iter().zip(paths.lines()) {
            let path = root.join(path);
            if matches!(name, "commondir" | "packed-refs") && !path.exists() {
                continue;
            }
            if Some(name) == head_ref && name.starts_with("refs/") && !path.exists() {
                // Advancing a packed branch can create a loose ref without
                // touching HEAD or packed-refs. Watch the containing ref dir
                // where available; a missing path would always be dirty.
                watch(path.parent().filter(|dir| dir.is_dir()).unwrap_or(&path));
            } else {
                watch(&path);
            }
        }
    } else if dotgit.is_dir() {
        watch(&dotgit.join("HEAD"));
    }
}

fn main() {
    // Vendored libgit2 exports symbols on MSVC. Our executables don't need
    // an import library, whose creation link.exe reports on stdout.
    if env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        println!("cargo:rustc-link-arg=/NOIMPLIB");
    }

    let root = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("Cargo manifest dir"))
        .parent()
        .expect("Pi^n root")
        .to_path_buf();
    let release = env::var("PROFILE").as_deref() == Ok("release");
    let commit = git(&root, &["rev-parse", "--verify", "HEAD"])
        .map(|sha| sha.trim().to_owned())
        .filter(|sha| sha.len() == 40 && sha.bytes().all(|c| c.is_ascii_hexdigit()))
        .unwrap_or_else(|| "unknown".into());
    // Release binaries (including Harbor benchmarks) verify full checkout
    // cleanliness against every tracked file. Debug builds always report dirty
    // so editing frontend/docs/scripts never triggers a full Rust rebuild while
    // still never falsely reporting a dirty tree as the clean HEAD.
    let clean = release
        && git(
            &root,
            &["status", "--porcelain", "--untracked-files=normal"],
        )
        .is_some_and(|status| status.trim().is_empty());
    println!("cargo:rustc-env=PI_N_BUILD_COMMIT={commit}");
    println!(
        "cargo:rustc-env=PI_N_BUILD_DIRTY={}",
        if clean { "0" } else { "1" }
    );

    println!("cargo:rerun-if-changed=build.rs");
    if release {
        // A newly untracked file can appear anywhere between builds. A deliberately
        // absent input asks Cargo to refresh release provenance on every invocation.
        watch(&PathBuf::from(env::var_os("OUT_DIR").expect("Cargo output dir"))
            .join("always-refresh-release-identity"));
    } else {
        watch_git(&root);
    }
}
