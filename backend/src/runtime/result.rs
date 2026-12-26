//! Runtime result operations.
use crate::model::RunPhase;
use super::*;

pub(crate) struct ResultJob {
    run_id: String,
    root: PathBuf,
    config: Config,
    descriptor: crate::environment::ResultDescriptor,
    input: crate::environment::CompositeResult,
    args: Vec<String>,
    retry: bool,
}

#[cfg(all(test, feature = "fixture"))]
impl ResultJob {
    /// Fault injection into a copied worker input only; no durable descriptor or
    /// installed host binary is modified by runtime-evidence regression tests.
    pub(crate) fn fixture_environment_launch(&mut self, reference: String) {
        self.descriptor.result.launch_ref = reference;
    }
}

impl Runtime {
    /// A source batch has no managed result, and even a private batch may
    /// publish only files. An older descriptor is history, not a launch target
    /// for newer work. Use replay evidence rather than the current cwd flag or
    /// a checkpoint's retained published_head (source work never advances it).
    pub(super) fn require_current_batch_result(&self) -> Result<(), String> {
        if !self.batch_workspaces() {
            return Ok(());
        }
        let current = self
            .state
            .events
            .iter()
            .rev()
            .find_map(|event| match &event.kind {
                EventKind::ResultPublished { .. } => Some(true),
                EventKind::ExecutionBatchStarted { .. } => Some(false),
                _ => None,
            });
        if current == Some(false) {
            return Err("The latest batch has no current managed result; a retained private result cannot represent source or newer batch work".into());
        }
        Ok(())
    }

    pub fn result_descriptor(&self) -> Result<crate::environment::ResultDescriptor, String> {
        self.require_current_file_contract()?;
        self.require_current_batch_result()?;
        let descriptor = self
            .state
            .published_result
            .clone()
            .ok_or("No managed result has been published")?;
        descriptor.validate_format()?;
        if self
            .state
            .published_head
            .as_deref()
            .is_some_and(|head| head != descriptor.result.code_ref)
        {
            return Err("Published result is stale; republish before using it".into());
        }
        let results: Vec<_> = std::iter::once(&descriptor.result)
            .chain(descriptor.entries.iter().map(|entry| &entry.result))
            .collect();
        let store = self.environments()?.ok_or("No managed environment store")?;
        for result in &results {
            if !result.resource_refs.is_empty() {
                return Err("Unsupported result resource format; publish a new Run".into());
            }
            store.validate_result_metadata(result)?;
            if result.code_ref != descriptor.result.code_ref {
                return Err("Published entries do not refer to the same project code".into());
            }
        }
        let repository = resolve_repository(
            &self.root,
            self.state.config.as_ref().ok_or("Missing config")?,
        )?;
        workspace::repository_git(
            &repository,
            &[
                "cat-file",
                "-e",
                &format!("{}^{{commit}}", descriptor.result.code_ref),
            ],
        )?;
        Ok(descriptor)
    }

    /// Synchronous convenience for offline callers; HTTP releases the Run mutex
    /// after reservation and reacquires it only for Prepared/Finished events.
    pub fn launch_result(&mut self, args: &[String]) -> Result<String, String> {
        let (job, control) = self.start_result(args)?;
        let outcome = perform_result(&job, &control, |input| {
            self.emit(EventKind::ResultExecutionPrepared { input })
        });
        self.finish_result(&job, &control, outcome)
    }

    pub(crate) fn start_result(
        &mut self,
        args: &[String],
    ) -> Result<(ResultJob, crate::process_control::ResultControl), String> {
        self.start_result_entry(args, None)
    }

    pub(crate) fn start_result_entry(
        &mut self,
        args: &[String],
        entry: Option<&str>,
    ) -> Result<(ResultJob, crate::process_control::ResultControl), String> {
        let retry = self
            .state
            .result_execution
            .as_ref()
            .is_some_and(|e| e.status == "failed");
        if self.active()
            || !(self.state.phase == RunPhase::Completed || self.state.phase == RunPhase::NeedsAttention && retry)
        {
            return Err(
                "Wait for successful publication or explicitly retry the failed result execution"
                    .into(),
            );
        }
        if args.iter().any(|arg| arg.contains('\0')) {
            return Err("NUL in result arguments".into());
        }
        self.require_current_batch_result()?;
        let descriptor = self
            .state
            .published_result
            .clone()
            .ok_or("No managed result has been published")?
            .for_entry(entry)?;
        if self
            .state
            .published_head
            .as_deref()
            .is_some_and(|head| head != descriptor.result.code_ref)
        {
            return Err("Published result is stale; republish before launching it".into());
        }
        if retry
            && self
                .state
                .result_execution
                .as_ref()
                .is_some_and(|execution| {
                    execution.input.layout.as_deref() != Some(&descriptor.workspace)
                })
        {
            return Err(
                "Retry must use the failed business entry and its partial workspace".into(),
            );
        }
        let config = self.state.config.clone().ok_or("Missing config")?;
        if !descriptor.result.resource_refs.is_empty() {
            return Err("Unsupported result resource format; publish a new Run".into());
        }
        config
            .environment
            .as_ref()
            .ok_or("Missing environment policy")?
            .validate()?;
        let input = crate::environment::CompositeResult {
            generation: Uuid::new_v4().to_string(),
            ..descriptor.result.clone()
        };
        let control = crate::process_control::ResultControl::begin(&self.state.run_id)?;
        self.emit(EventKind::ResultExecutionStarted {
            input: input.clone(),
            args: args.to_vec(),
        })?;
        Ok((
            ResultJob {
                run_id: self.state.run_id.clone(),
                root: self.root.clone(),
                config,
                descriptor,
                input,
                args: args.to_vec(),
                retry,
            },
            control,
        ))
    }

    pub(crate) fn finish_result(
        &mut self,
        job: &ResultJob,
        control: &crate::process_control::ResultControl,
        outcome: Result<(String, crate::environment::ResultDescriptor), String>,
    ) -> Result<String, String> {
        if self.state.run_id != job.run_id
            || !self.state.result_execution.as_ref().is_some_and(|e| {
                e.status == "running" && e.input.generation == job.input.generation
            })
        {
            return Err("Stale native result writer cannot commit to this Run/generation".into());
        }
        let generation = job.input.generation.clone();
        match outcome {
            Ok((output, descriptor)) => {
                if let Err(error) =
                    control.finish(|| self.emit(EventKind::ResultExecutionFinished { descriptor }))
                {
                    let _ = self.emit(EventKind::ResultExecutionFailed {
                        generation,
                        error: format!("Native result commit failed: {error}"),
                    });
                    return Err(error);
                }
                Ok(output)
            }
            Err(error) => {
                self.emit(EventKind::ResultExecutionFailed {
                    generation,
                    error: error.clone(),
                })?;
                Err(error)
            }
        }
    }
}

pub(crate) fn perform_result(
    job: &ResultJob,
    control: &crate::process_control::ResultControl,
    mut on_prepared: impl FnMut(crate::environment::CompositeResult) -> Result<(), String>,
) -> Result<(String, crate::environment::ResultDescriptor), String> {
    crate::process_control::with_owner(&job.run_id, || {
        crate::process_control::with_resource_limits(
            job.config
                .environment
                .as_ref()
                .and_then(|e| e.resources.as_ref()),
            || {
                control.check()?;
                let policy = job
                    .config
                    .environment
                    .as_ref()
                    .ok_or("Missing environment policy")?;
                let _device = crate::environment_resources::acquire(policy)?;
                let store = crate::environment::Environments::new(&job.root, &job.run_id, policy)?;
                store.validate_result(&job.descriptor.result)?;
                if !job.descriptor.result.resource_refs.is_empty() {
                    return Err("Unsupported result resource format; publish a new Run".into());
                }
                let path = Path::new(&job.descriptor.workspace);
                let mut exclusions = store.exclusions_at(path, &job.descriptor.result.launch_ref)?;
                let repository = resolve_repository(&job.root, &job.config)?;
                workspace::repository_git(
                    &repository,
                    &[
                        "cat-file",
                        "-e",
                        &format!("{}^{{commit}}", job.descriptor.result.code_ref),
                    ],
                )?;
                let present = path.is_dir();
                if job.retry && !present {
                    return Err("Failed native result partial view is missing; refusing a silent reset to the published result".into());
                }
                if present && !job.retry {
                    crate::workspace_view::verify_result_scoped(
                        path,
                        &repository,
                        &job.descriptor.result.code_ref,
                        &exclusions,
                    )?;
                    if workspace::git(path, &["rev-parse", "HEAD"])?
                        != job.descriptor.result.code_ref
                        || !workspace::repository_status(path, &exclusions)?.is_empty()
                    {
                        return Err("Published code view changed outside its writer lease".into());
                    }
                    store.verify_view(
                        path,
                        &job.descriptor.result.launch_ref,
                        &job.descriptor.result.environment_ref,
                    )?;
                }
                control.check()?;
                store.record_selected(
                    &job.input.generation,
                    &job.input.code_ref,
                    &job.descriptor.result,
                )?;
                if !present {
                    store.validate_history_result_at(
                        path,
                        &job.descriptor.result,
                        &job.descriptor.result.launch_ref,
                    )?;
                    store.preflight_runtime_evidence(path, &job.descriptor.result)?;
                    store.preflight_project_runtime_evidence(
                        &repository,
                        &job.descriptor.result.code_ref,
                        &job.descriptor.result,
                    )?;
                    workspace::prepare_with_merger_expected_for_run_scoped(
                        &repository,
                        path,
                        &job.descriptor.result.code_ref,
                        &[],
                        &job.descriptor.result.code_ref,
                        Some(&job.run_id),
                        &exclusions,
                        true,
                        || Err("Result reconstruction cannot require a Merger".into()),
                    )?;
                }
                let generation = &job.input.generation;
                let head = workspace::snapshot_node_scoped(
                    path,
                    &repository,
                    "result",
                    Some(&job.run_id),
                    &exclusions,
                )?;
                let input = store.prepare(
                    path,
                    &job.descriptor.result,
                    generation,
                    &head,
                    vec![],
                    present && job.retry,
                    !present,
                )
                .map_err(workspace::PreparationError::into_message)?;
                control.check()?;
                on_prepared(input.clone())?;
                let session = job
                    .root
                    .join("environments")
                    .join(&job.run_id)
                    .join("sessions")
                    .join(generation);
                fs::create_dir_all(&session).map_err(|e| e.to_string())?;
                #[cfg(not(feature = "fixture"))]
                let mut command = crate::native::execution_command(
                    engine::PiRole::NodeAgent,
                    &repository,
                    path,
                    &job.root,
                    &session,
                )?;
                #[cfg(feature = "fixture")]
                let mut command = crate::native::fixture_execution_command(path)?;
                command.arg("--pi-n-run-result").args(&job.args);
                command
                    .env("PI_N_MODE", "result")
                    .env("PI_N_EXECUTION_KIND", "graph")
                    .env("PI_N_WORKSPACE_ROOT", crate::native::host_path(path))
                    .env(
                        "PI_N_ORIGINAL_ROOT",
                        crate::native::host_path(&repository),
                    );
                crate::environment::bind_command(
                    &mut command,
                    &job.root,
                    &job.run_id,
                    policy,
                    &input,
                    path,
                    &session,
                )?;
                let timeout = policy
                    .resources
                    .as_ref()
                    .and_then(|r| r.result_timeout_seconds)
                    .map(std::time::Duration::from_secs);
                let output_limit = policy
                    .resources
                    .as_ref()
                    .and_then(|r| r.max_output_bytes)
                    .unwrap_or(4 * 1024 * 1024) as usize;
                let output = crate::environment::controlled_output_with_limits(
                    command,
                    timeout,
                    output_limit,
                )?;
                control.check()?;
                let input = store.discover(path, &input, &session)?;
                exclusions.extend(store.exclusions_at(path, &input.launch_ref)?);
                store.prove_accelerator(&repository, path, &input)?;
                policy.check_tracked(path)?;
                let head = workspace::snapshot_node_scoped(
                    path,
                    &repository,
                    "result",
                    Some(&job.run_id),
                    &exclusions,
                )?;
                let result = store.seal(path, &input, &head, vec![])?;
                let mut descriptor = store.descriptor(&job.run_id, &result)?;
                if !job.descriptor.entries.is_empty() {
                    descriptor.schema = job.descriptor.schema;
                    descriptor.default_entry = job.descriptor.default_entry.clone();
                    descriptor.entries = job.descriptor.entries.clone();
                    for entry in descriptor
                        .entries
                        .iter_mut()
                        .filter(|entry| entry.workspace == descriptor.workspace)
                    {
                        entry.result = result.clone();
                    }
                }
                Ok((
                    String::from_utf8(output).map_err(|e| e.to_string())?,
                    descriptor,
                ))
            },
        )
    })
}
