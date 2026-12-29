//! An inline conflict and an admitted continuation share Pi execution,
//! validation and terminal conversion, but not admission or session ownership.
use super::validation::{output_failure, persist_output, run_validated_merger};
use super::{process_control, workspace};
use crate::{
    engine::{ExecutionInput, PiModelConfig, PiRequest, PiRole},
    model::{now, Config, EventKind, Execution, ExecutionConfig, ExecutionFailure, FailureKind, ImageAttachment},
    process_control::OperationControl,
};
use std::{
    fs::{self, OpenOptions},
    path::Path,
};
use uuid::Uuid;

mod checkout;
use checkout::Checkout;

const MERGER_GIT_INSTRUCTIONS: &str =
    "Use the existing Git repository. Do not initialize a repository or create commits.";

const PROJECT_MERGER_INSTRUCTIONS: &str = "Use the supplied GIT_DIR and GIT_WORK_TREE even if .git is absent. Do not override them, initialize a repository or create commits.";

const MERGER_SELF_CHECK: &str = "- Run git ls-files -u to find all conflicts, including binary files and deletions.\n- Inspect both sides and preserve valid changes from each. Choose one side only where the changes are incompatible. Remove leftover conflict markers; do not reset merge history.\n- Write the resolved files. To explicitly keep unchanged content use git add -f -- <paths>, or git rm -- <paths> for intentional deletions. Do not stage runtime internals or managed environments/caches.\n- Stop once the files can be merged. Formatting, builds and tests are not acceptance criteria.";

pub(crate) fn merger_prompt(query: &str, bound: bool) -> String {
    let instructions = if bound {
        PROJECT_MERGER_INSTRUCTIONS
    } else {
        MERGER_GIT_INSTRUCTIONS
    };
    format!(
        "Resolve the merge conflicts. The workspace objective is context, not a task to execute.\n\n{instructions}\n\n{MERGER_SELF_CHECK}\n\n<workspace_objective>\n{query}\n</workspace_objective>"
    )
}

pub(crate) enum MergerTarget<'a> {
    Publication,
    Node { id: &'a str, revision: usize },
}

pub(crate) struct MergerRequest<'a> {
    pub target: MergerTarget<'a>,
    pub repository: &'a Path,
    pub query: &'a str,
    pub config: &'a ExecutionConfig,
    pub root: &'a Path,
    pub attempt: usize,
    pub exclusions: &'a [String],
}

pub(crate) type MergerResult = Result<String, ExecutionFailure>;

pub(crate) fn merger_terminal(id: String, result: MergerResult) -> EventKind {
    match result {
        Ok(head) => EventKind::MergerFinished {
            execution_id: id,
            head,
            output_bytes: 0,
            metrics: None,
        },
        Err(error) => EventKind::MergerFailed {
            execution_id: id,
            error,
            output_bytes: 0,
            metrics: None,
        },
    }
}

fn report(
    id: String,
    result: MergerResult,
    mut emit: impl FnMut(EventKind) -> Result<(), String>,
) -> Result<(), String> {
    let failure = result.as_ref().err().map(|error| error.as_str().to_owned());
    emit(merger_terminal(id, result))?;
    failure.map_or(Ok(()), Err)
}

pub fn resolve_with_merger(
    repository: &Path,
    query: &str,
    config: &Config,
    root: &Path,
    attempt: usize,
    emit: impl FnMut(EventKind) -> Result<(), String>,
) -> Result<(), String> {
    MergerRequest {
        target: MergerTarget::Publication,
        repository,
        query,
        config: &ExecutionConfig::from(config),
        root,
        attempt,
        exclusions: &config
            .environment
            .as_ref()
            .map(|e| e.exclusions())
            .unwrap_or_default(),
    }
    .resolve(emit)
}

impl MergerRequest<'_> {
    pub(crate) fn resolve(
        self,
        mut emit: impl FnMut(EventKind) -> Result<(), String>,
    ) -> Result<(), String> {
        let id = Uuid::new_v4().to_string();
        let operation = OperationControl::reserve_merger(
            &process_control::current_owner().unwrap_or_default(),
            &id,
        )?;
        let checkout = Checkout::initial(self.repository, Path::new(&self.config.repository), self.exclusions)?;
        let (node, revision) = match self.target {
            MergerTarget::Publication => ("merger".to_owned(), 1),
            MergerTarget::Node { id, revision } => (format!("merge:{id}"), revision),
        };
        let execution = Execution {
            id: id.clone(),
            node,
            revision,
            attempt: self.attempt,
            session_id: id.clone(),
            worktree: checkout.path.to_string_lossy().into_owned(),
            before: checkout.before.clone(),
            workspace_lineage: vec![],
            after: None,
            input: None,
            result: None,
            status: "running".into(),
            output: String::new(),
            output_bytes: 0,
            pid: None,
            started_at: now(),
            completed_at: None,
            metrics: None,
        };
        let directory = self.root.join("mergers").join(&id);
        // Ownership is durable before any attempt log is allocated.
        emit(EventKind::MergerStarted {
            execution: execution.clone(),
        })?;
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| -> MergerResult {
            let mut log = fs::create_dir_all(&directory)
                .and_then(|_| {
                    OpenOptions::new()
                        .create_new(true)
                        .write(true)
                        .open(directory.join("output.jsonl"))
                })
                .map_err(|error| {
                    ExecutionFailure::new(FailureKind::Persistence, error.to_string())
                })?;
            let prompt = merger_prompt(self.query, crate::workspace_view::is_bound(&checkout.path));
            Turn {
                execution: &execution,
                config: self.config,
                session_dir: &directory,
                task: "Resolve merge conflicts".into(),
                images: None,
                prompt: Some(&prompt),
            }
            .run(&operation, &checkout, |event| match event {
                EventKind::Output { execution_id, text } => persist_output(&mut log, text, |text| {
                    emit(EventKind::Output { execution_id, text })
                }),
                binding => emit(binding),
            })
        }))
        .unwrap_or_else(|_| Err("Merger worker panicked".into()));
        // A terminal can immediately unblock another owner of this checkout.
        drop(checkout);
        let outcome = report(id.clone(), result, emit);
        if let Ok(bytes) = serde_json::to_vec_pretty(&serde_json::json!({
            "id": id, "name": "merger", "node": execution.node, "cwd": execution.worktree,
            "status": if outcome.is_ok() { "completed" } else { "failed" },
            "error": outcome.as_ref().err(),
        })) {
            if let Err(error) = fs::write(directory.join("result.json"), bytes) {
                eprintln!(
                    "[Pi^n] [Merger] Cannot write auxiliary result.json for '{}': {error}",
                    execution.node
                );
            }
        }
        outcome
    }
}

/// Continue the same Pi session under a new native execution identity.
/// The caller already owns MergerStarted; only output is streamed here.
pub(crate) struct MergerContinuation<'a> {
    pub previous: &'a Execution,
    pub execution: &'a Execution,
    pub instruction: ExecutionInput<'a>,
    pub images: Option<&'a [ImageAttachment]>,
    pub config: &'a ExecutionConfig,
    pub session_dir: &'a Path,
    pub run_id: Option<&'a str>,
    pub exclusions: &'a [String],
}

impl MergerContinuation<'_> {
    pub(crate) fn run(
        self,
        operation: &OperationControl,
        output: impl FnMut(EventKind) -> Result<(), String>,
    ) -> MergerResult {
        process_control::check_current_owner_stop_typed()?;
        let previous = self.previous;
        let execution = self.execution;
        if execution.node != previous.node
            || execution.session_id != previous.session_id
            || execution.revision != previous.revision
            || execution.id == previous.id
        {
            return Err("Merger continuation changed its execution or session binding".into());
        }
        let checkout =
            Checkout::continuation(execution, Path::new(&self.config.repository), self.run_id, self.exclusions)?;
        if !crate::path_identity::same_path(Path::new(&previous.worktree), &checkout.path) {
            crate::session_branch::rebind_session_cwd_by_header(
                self.session_dir,
                &execution.session_id,
                &checkout.path,
            )?;
        }
        Turn {
            execution,
            config: self.config,
            session_dir: self.session_dir,
            task: self.instruction,
            images: self.images,
            prompt: None,
        }
        .run(operation, &checkout, output)
    }
}

pub fn continue_merger_for_node(
    previous: &Execution,
    execution: &Execution,
    instruction: &str,
    images: Option<&[ImageAttachment]>,
    config: &Config,
    session_dir: &Path,
    mut emit: impl FnMut(EventKind) -> Result<(), String>,
) -> Result<(), String> {
    let operation = OperationControl::reserve_merger(
        &process_control::current_owner().unwrap_or_default(),
        &execution.id,
    )?;
    let result = MergerContinuation {
        previous,
        execution,
        instruction: instruction.into(),
        images,
        config: &ExecutionConfig::from(config),
        session_dir,
        run_id: None,
        exclusions: &config
            .environment
            .as_ref()
            .map(|e| e.exclusions())
            .unwrap_or_default(),
    }
    .run(&operation, &mut emit);
    report(execution.id.clone(), result, emit)
}

struct Turn<'a> {
    execution: &'a Execution,
    config: &'a ExecutionConfig,
    session_dir: &'a Path,
    task: ExecutionInput<'a>,
    images: Option<&'a [ImageAttachment]>,
    prompt: Option<&'a str>,
}

impl Turn<'_> {
    fn run(
        self,
        operation: &OperationControl,
        checkout: &Checkout<'_>,
        mut output: impl FnMut(EventKind) -> Result<(), String>,
    ) -> MergerResult {
        let model = PiModelConfig::resolve(PiRole::Merger, self.config);
        let config = model.effective_config(self.config);
        run_validated_merger(
            operation,
            PiRequest {
                role: PiRole::Merger,
                config: &config,
                cwd: &checkout.path,
                task: self.task,
                session_dir: self.session_dir,
                extension: None,
                tools: None,
                session_id: Some(&self.execution.session_id),
                thinking: model.thinking.as_deref(),
                binding: crate::engine::ExecutionBinding {
                    execution_id: Some(self.execution.id.clone()),
                    git_dir: workspace::private_git_dir(&checkout.path),
                    ..Default::default()
                },
                system_prompt: self.prompt,
                images: self.images,
            },
            &mut output,
            || checkout.validate(),
        )?;
        let head = checkout.head()?;
        if let Some(text) =
            workspace::commit_summary_record(&checkout.path, &checkout.before, &head)
        {
            output(EventKind::Output { execution_id: self.execution.id.clone(), text }).map_err(output_failure)?;
        }
        process_control::check_current_owner_stop_typed()?;
        Ok(head)
    }
}
