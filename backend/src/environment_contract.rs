//! Persisted environment records shared by Run replay, discovery and native
//! execution. Decoding evidence is not permission to use it on this machine.
//! Host checks and resource acquisition stay in their respective adapters.
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Ownership evidence is independent of which environment is currently active.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnvironmentScope {
    pub root: String,
    pub path: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LaunchConfig {
    /// An explicit native executable, bound to the project or external state root.
    pub entry: String,
    /// Complete business PATH, not additions to an inherited host PATH.
    pub path: Vec<String>,
    /// Business PATH before activation. Automatic policies persist it;
    /// explicit launches may omit activation/unbinding support.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unbound_path: Option<Vec<String>>,
    pub shell: String,
    #[serde(default)]
    pub variables: BTreeMap<String, String>,
    /// Names only. Values (including credentials) are injected, never persisted.
    #[serde(default)]
    pub inherit: Vec<String>,
    /// Source-like business variables remain transient, never serialized into L.
    /// Older explicit policies retain their allowlisted inheritance contract.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub inherit_ambient: bool,
    /// Trusted Bash initialization, e.g. a declared Conda activation hook.
    #[serde(default)]
    pub hook: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub managed_scopes: Vec<String>,
    /// Root-qualified ownership. Persisted L records always carry this field;
    /// Some(empty) represents a current unbound launch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owned_scopes: Option<Vec<EnvironmentScope>>,
    /// Non-owning hints from previous business processes. Runtime never copies,
    /// activates or cleans these environments.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ambient_hints: Vec<AmbientEnvironmentHint>,
    /// Runtime-verified lazy binding. Absent in all pre-discovery records.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment: Option<Binding>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EnvironmentConfig {
    pub mode: String,
    pub platform: String,
    pub arch: String,
    pub scopes: Vec<String>,
    #[serde(default)]
    pub caches: Vec<String>,
    /// "fixed" (default guarantee) or explicitly asserted "relocatable".
    pub layout: String,
    pub launch: LaunchConfig,
    /// Explicit native baseline identity probe. First element must be absolute.
    pub baseline: Vec<String>,
    /// Executed once in each independently initialized root view, without Agent.
    #[serde(default)]
    pub initialize: Vec<String>,
    /// Import source scopes only with an explicitly relocatable layout.
    #[serde(default)]
    pub import_source: bool,
    /// Only this predeclared file may update L; arbitrary activation is ignored.
    #[serde(default)]
    pub launch_file: Option<String>,
    /// Consumer -> authoritative ordinary parent. No directory/environment merge.
    #[serde(default)]
    pub authority: BTreeMap<String, String>,
    #[serde(default)]
    pub allow_descendant: bool,
    /// Strong requirements fail closed when not implemented/verified.
    #[serde(default)]
    pub require: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resources: Option<Resources>,
    /// The current workspace starts unbound; ordinary business tools may create
    /// or switch environments and Runtime records only verifiable private ones.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub discovery: bool,
    /// Runtime may inherit a safe local environment without requiring parents to
    /// agree. This is an internal admission mode, not a user configuration.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub best_effort: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Domain {
    pub platform: String,
    pub arch: String,
    pub baseline: String,
    pub policy: String,
    pub contract: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InheritanceInput {
    pub node: String,
    pub environment_ref: String,
    pub launch_ref: String,
    pub layout: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InheritanceDecision {
    pub reason: String,
    pub inputs: Vec<InheritanceInput>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CompositeResult {
    pub domain: Domain,
    pub code_ref: String,
    pub environment_ref: String,
    pub launch_ref: String,
    #[serde(deserialize_with = "deserialize_current_resource_refs")]
    pub resource_refs: Vec<String>,
    /// None only for an empty/unbound initialization snapshot.
    pub layout: Option<String>,
    pub generation: String,
    #[serde(default)]
    pub selected_from: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inheritance: Option<InheritanceDecision>,
}

fn deserialize_current_resource_refs<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<String>, D::Error> {
    let refs = Vec::<String>::deserialize(deserializer)?;
    if !refs.is_empty() {
        return Err(serde::de::Error::custom(
            "Unsupported project-file resource references",
        ));
    }
    Ok(refs)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultEntry {
    pub name: String,
    pub result: CompositeResult,
    pub workspace: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultDescriptor {
    #[serde(deserialize_with = "deserialize_result_schema")]
    pub schema: usize,
    pub run_id: String,
    pub result: CompositeResult,
    pub config: EnvironmentConfig,
    /// A result must be prepared by Runtime, not activated in the source folder.
    pub workspace: String,
    /// Schema 2 publishes independent business entries, never a merged env tree.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub entries: Vec<ResultEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_entry: Option<String>,
}

fn deserialize_result_schema<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<usize, D::Error> {
    let schema = usize::deserialize(deserializer)?;
    if schema != 2 {
        return Err(serde::de::Error::custom(
            "Unsupported published result descriptor schema",
        ));
    }
    Ok(schema)
}

impl ResultDescriptor {
    pub(crate) fn validate_format(&self) -> Result<(), String> {
        if self.schema != 2 || self.entries.is_empty() {
            return Err("Unsupported published result descriptor format".into());
        }
        Ok(())
    }

    pub(crate) fn for_entry(&self, name: Option<&str>) -> Result<Self, String> {
        self.validate_format()?;
        let name = name
            .or(self.default_entry.as_deref())
            .ok_or("Published result has independent business entries; specify entryId")?;
        let entry = self
            .entries
            .iter()
            .find(|entry| entry.name == name)
            .ok_or("Unknown published business entry")?;
        let mut selected = self.clone();
        selected.result = entry.result.clone();
        selected.workspace = entry.workspace.clone();
        Ok(selected)
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Resources {
    /// Windows Job aggregate committed memory, not a per-process RSS estimate.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_bytes: Option<u64>,
    /// Windows Job CPU hard cap in basis points (10000 = all host CPUs).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu_rate: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<Device>,
    /// Initialization can involve large offline packages; finite, explicit limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initialize_timeout_seconds: Option<u64>,
    /// None permits long-running result workloads until explicit cancellation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_timeout_seconds: Option<u64>,
    /// Bounded stdout/stderr retention for long native workloads.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output_bytes: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Device {
    pub backend: String,
    /// CUDA uses exact GPU UUIDs, never host ordinals or all available devices.
    pub ids: Vec<String>,
    /// Existing absolute native nvidia-smi; no PATH lookup or global fallback.
    pub probe: String,
}

/// Non-owning description of an external environment actually selected by a
/// business Bash tool. It is evidence for the next Node, never an authorization.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AmbientEnvironmentHint {
    pub manager: String,
    pub selector: String,
    pub executable: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Binding {
    pub kind: String,
    pub prefix: String,
    pub abi: String,
    /// Ownership root for `prefix`, explicit in every bound launch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub root: Option<String>,
    /// Bounded native files observed with the ABI proof. Required when bound.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_evidence: Option<RuntimeEvidence>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(deny_unknown_fields)]
pub(crate) struct Selector {
    pub(crate) path: String,
    pub(crate) target: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(tag = "location", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum RuntimeFile {
    Root {
        root: String,
        path: String,
        blob: String,
    },
    External {
        path: String,
        blob: String,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuntimeEvidence {
    pub(crate) schema: u32,
    pub(crate) roots: BTreeMap<String, String>,
    pub(crate) files: Vec<RuntimeFile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) selectors: Option<Vec<Selector>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) external_selectors: Option<Vec<Selector>>,
}
