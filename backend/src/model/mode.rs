//! One mode payload per Run. RunEntry owns lifecycle authority, including
//! whether a Compile draft can dispatch. No mode is selected by node count.
use super::*;

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CompileState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_graph: Option<Graph>,
    /// Display-only foreground Planner preview of the draft topology, not the
    /// unapproved graph itself. Cleared when the turn commits, fails or
    /// aborts, and whenever live work starts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_graph: Option<Graph>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub planning_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub planning: Option<PlanningSummary>,
    /// Compile-only topology. Direct owns a single source slot and never
    /// constructs a dependency graph or a compiled plan during execution.
    pub graph: Graph,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config: Option<CompileConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub isolated_workspaces: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub batch_handoff: Option<BatchHandoff>,
    pub plan: Option<Plan>,
    /// Logical turn intent, frozen when Started claims the input. Neither a
    /// later revision nor a different working directory can reclassify it.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub standalone_execution_ids: BTreeSet<String>,
    #[serde(default)]
    pub mergers: Vec<Execution>,
    #[serde(default)]
    pub publication: Option<Publication>,
    pub base: String,
    /// Most recent sealed source, independent of the approval-time base.
    pub latest_source_base: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_branch: Option<String>,
    #[serde(flatten)]
    pub published: PublishedState,
    #[serde(flatten)]
    pub feedback: FeedbackState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment_baseline: Option<CompositeResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment_policy: Option<String>,
    #[serde(skip)]
    pub preview_plan: std::sync::OnceLock<Option<Plan>>,
    #[serde(skip)]
    pub compiled: std::sync::OnceLock<std::sync::Arc<crate::compiler::CompiledGraph>>,
}

#[derive(Clone, Debug, Default)]
pub enum RunData {
    #[default]
    Empty,
    Direct(DirectState),
    Compile(Box<CompileState>),
}

impl From<CompileState> for RunData {
    fn from(state: CompileState) -> Self {
        Self::Compile(Box::new(state))
    }
}

impl RunData {
    pub fn direct(&self) -> Option<&DirectState> {
        match self {
            Self::Direct(direct) => Some(direct),
            _ => None,
        }
    }

    pub fn compile(&self) -> Option<&CompileState> {
        match self {
            Self::Compile(graph) => Some(graph),
            _ => None,
        }
    }

    /// Shared reads can enumerate graph-only evidence without allocating any
    /// for a Direct conversation. This empty view grants no execution rights.
    pub fn compile_view(&self) -> &CompileState {
        static EMPTY: std::sync::LazyLock<CompileState> =
            std::sync::LazyLock::new(CompileState::default);
        self.compile().unwrap_or(&EMPTY)
    }

    pub fn compile_mut(&mut self) -> &mut CompileState {
        if matches!(self, Self::Empty) {
            *self = Self::Compile(Box::default());
        }
        match self {
            Self::Compile(state) => state,
            _ => unreachable!("Compile-only mutation on a Direct conversation"),
        }
    }

    pub(crate) fn mergers_mut(&mut self) -> std::slice::IterMut<'_, Execution> {
        match self {
            Self::Compile(state) => state.mergers.iter_mut(),
            _ => [].iter_mut(),
        }
    }
}

// Only wire records have flat fields. Decode the profile exactly once,
// according to the durable entry, before constructing the mode payload.
impl Serialize for RunData {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        #[derive(Serialize)]
        struct DirectRecord<'a> {
            config: &'a DirectConfig,
            #[serde(flatten)]
            fields: &'a CompileState,
        }
        match self {
            Self::Direct(direct) => DirectRecord {
                config: &direct.config,
                fields: self.compile_view(),
            }
            .serialize(serializer),
            _ => self.compile_view().serialize(serializer),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SnapshotRecord {
    format_version: Option<u32>,
    run_id: String,
    title: Option<String>,
    original_goal: String,
    config: Option<serde_json::Value>,
    model_config: Option<RunModelConfig>,
    nodes: BTreeMap<String, NodeState>,
    executions: Vec<Execution>,
    #[serde(default)]
    superseded_execution_ids: Vec<String>,
    events: Vec<Event>,
    #[serde(flatten)]
    lifecycle: RunState,
    #[serde(default)]
    execution_stop_requests: Vec<String>,
    run_metrics: Option<RunMetrics>,
    #[serde(flatten)]
    fields: CompileState,
}

impl TryFrom<SnapshotRecord> for Snapshot {
    type Error = String;

    fn try_from(record: SnapshotRecord) -> Result<Self, String> {
        let SnapshotRecord {
            format_version,
            run_id,
            title,
            original_goal,
            config,
            model_config,
            nodes,
            executions,
            superseded_execution_ids,
            events,
            lifecycle,
            execution_stop_requests,
            run_metrics,
            mut fields,
        } = record;
        let mut state = Self {
            run_id,
            title,
            original_goal,
            model_config,
            nodes,
            executions,
            superseded_execution_ids,
            events,
            lifecycle,
            execution_stop_requests,
            run_metrics,
            ..Default::default()
        };
        state.mode = match state.entry {
            RunEntry::Direct { .. } => {
                let config =
                    serde_json::from_value::<DirectConfig>(config.ok_or("Missing Direct profile")?)
                        .map_err(|error| error.to_string())?;
                if let Some(settings) = &state.model_config {
                    settings.validate_direct_roles()?;
                }
                // Checkpoint graph and plan are display projections. Raw domain
                // serialization has no topology. Neither grants graph authority.
                let shape_valid = if format_version.is_some() {
                    fields.isolated_workspaces == Some(false)
                        && fields.graph == *state.projected_graph()
                        && fields.plan == *state.projected_plan()
                } else {
                    fields.isolated_workspaces.is_none()
                        && fields.graph == Graph::default()
                        && fields.plan.is_none()
                };
                if !shape_valid
                    || !fields.mergers.is_empty()
                    || fields.publication.is_some()
                    || fields.batch_handoff.is_some()
                    || !fields.feedback.pending.is_empty()
                    || !fields.feedback.counts.is_empty()
                    || !fields.feedback.dependencies.is_empty()
                    || fields.planning.is_some()
                    || fields.planning_id.is_some()
                    || fields.review_graph.is_some()
                    || fields.preview_graph.is_some()
                    || fields.environment_baseline.is_some()
                    || fields.environment_policy.is_some()
                    || fields.published.head.is_some()
                    || !fields.published.heads.is_empty()
                    || fields.published.result.is_some()
                    || fields.published.execution.is_some()
                    || state.nodes.len() != 1
                    || !state.nodes.contains_key("task")
                {
                    return Err("Inconsistent Direct checkpoint".into());
                }
                RunData::Direct(DirectState { config })
            }
            RunEntry::Compile { .. } => {
                fields.config = config
                    .map(serde_json::from_value)
                    .transpose()
                    .map_err(|e| e.to_string())?;
                RunData::from(fields)
            }
            RunEntry::Empty => RunData::Empty,
        };
        Ok(state)
    }
}
