//! Deterministic test actuator, compiled only with the `fixture` Cargo feature.
//!
//! It replaces just the node-execution step so compiler, scheduler, workspaces,
//! event store and feedback logic can be exercised without a model. Shipping
//! builds contain no reference to it and only accept the `pi` engine.
use crate::model::Execution;
use std::{
    fs,
    path::{Path, PathBuf},
    thread,
    time::Duration,
};

pub const ENGINE: &str = "fixture";
pub const REPOSITORY: &str = "fixture-repository";

/// Session-sensitive process tests use the host's actual RPC prompt, not
/// the plain stdin of one-shot scripts which cannot carry a node turn ID.
#[cfg(test)]
pub(crate) fn session_worker(script: &Path, body: &str) -> Vec<String> {
    fs::write(script.with_file_name("session-worker.mjs"),
        include_str!("fixture/session-worker.mjs")).unwrap();
    fs::write(script, body).unwrap();
    vec![script.to_string_lossy().into_owned(), "--pi-n-test-rpc".into()]
}

/// Read the non-RPC launcher input before the shell drops its NUL prefix.
/// Feedback is a control frame; ordinary tasks are plain text.
#[cfg(test)]
pub(crate) fn read_shell_task() -> String {
    let prefix = serde_json::to_string(crate::execution_contract::CONTROL_PREFIX).unwrap();
    format!(r#"task=$(node -e '
const input = require("node:fs").readFileSync(0, "utf8");
const prefix = {prefix};
process.stdout.write(input.startsWith(prefix) ? JSON.parse(input.slice(prefix.length)).text : input);
') || exit $?
"#)
}

/// Isolated Git repository used as the source of worktrees for fixture runs.
pub fn repository(root: &Path) -> Result<PathBuf, String> {
    let path = root.join(REPOSITORY);
    fs::create_dir_all(&path).map_err(|error| error.to_string())?;
    if !path.join(".git").exists() {
        crate::workspace::git(&path, &["init"])?;
        fs::write(
            path.join("README.md"),
            "# Pi^n fixture\nAn isolated repository; no model calls.\n",
        )
        .map_err(|error| error.to_string())?;
        crate::workspace::git(&path, &["add", "README.md"])?;
        crate::workspace::git(&path, &["commit", "-m", "Initialize isolated fixture"])?;
    }
    Ok(path)
}

pub fn execute(
    execution: &Execution,
    task: &str,
    feedback_source: bool,
    mut on_output: impl FnMut(String),
) -> Result<String, String> {
    on_output(format!(
        "[fixture] Fresh execution {}\n[read] Inspecting isolated workspace\n",
        execution.session_id
    ));
    thread::sleep(Duration::from_millis(650));
    let output = if feedback_source && execution.attempt == 1 {
        "Fixture verification: add an empty-state message.\n<FEEDBACK>".into()
    } else if feedback_source {
        "Fixture verification passed.\n<ACCEPT>".into()
    } else {
        fs::write(
            Path::new(&execution.worktree)
                .join(format!("{}.md", crate::compiler::node_id(&execution.node))),
            format!(
                "# {}\n\n{}\n\nAttempt {}\n",
                execution.node, task, execution.attempt
            ),
        )
        .map_err(|error| error.to_string())?;
        format!(
            "Implemented {} in its isolated workspace.\nFixture execution #{} completed.",
            execution.node, execution.attempt
        )
    };
    on_output(format!("[assistant] {output}\n"));
    Ok(output)
}
