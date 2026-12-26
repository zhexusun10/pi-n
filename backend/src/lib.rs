pub(crate) fn trace_enabled() -> bool {
    static ENABLED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ENABLED.get_or_init(|| std::env::var_os("PI_N_RUNTIME_TRACE").is_some_and(|v| v == "1"))
}

mod activity;
#[path = "api_contract.rs"]
mod wire_contract;

/// Preserve the original public API here at the composition root. The wire
/// DTOs themselves must not depend on the HTTP registry.
pub mod api_contract {
    pub use crate::server::typescript_contract as typescript;
    pub use crate::wire_contract::*;

    pub fn is_read(command: &str, body: &serde_json::Value) -> bool {
        crate::server::commands::lookup(command).is_ok_and(|cmd| cmd.policy(body).read)
    }
}
mod attachment_inputs;
mod attachment_mentions;
mod byte_channel;
mod capabilities;
pub mod cleanup;
#[cfg(test)]
mod cleanup_tests;
use pi_n_host::codec;
mod hook_resources;
mod committed;
pub mod compact_transcript;
pub mod compiler;
pub mod engine;
pub mod environment;
mod environment_automatic;
mod environment_contract;
pub mod environment_discovery;
pub mod environment_resources;
pub mod file_changes;
#[cfg(feature = "fixture")]
pub mod fixture;
pub mod graph_merge;
mod keyed_gates;
#[cfg(target_os = "linux")]
pub mod linux_sandbox;
pub mod maintenance;
pub mod model;
mod model_window;
pub mod native;
mod native_copy;
mod native_runtime_storage;
mod path_identity;
mod path_safety;
pub mod pi_extensions;
mod planner_protocol;
pub mod process_control;
#[cfg(test)]
mod python_test_support;
pub mod provider_auth;
pub mod runtime;
pub use pi_n_host::runtime_lock;
pub mod sandbox;
mod scheduler;
pub mod server;
pub mod session_branch;
pub mod snapshot_view;
mod source_capture;
mod source_error;
mod startup;
pub mod store;
pub use pi_n_host::terminal;
pub mod workspace;
#[cfg(test)]
mod workspace_cleanliness_tests;
mod workspace_cleanup;
mod workspace_files;
mod workspace_git_index;
mod workspace_links;
mod workspace_metadata;
mod workspace_state;
mod workspace_symlinks;
mod workspace_view;

/// Process-wide disposable data root for tests. Fixtures that create or
/// materialize shadow Git metadata must call this first so no test writes into
/// the checkout's `.pi-n`. Unit tests resolve it automatically through
/// [`workspace::data_root`].
#[cfg(any(test, feature = "fixture"))]
#[doc(hidden)]
pub fn ensure_test_data_root() -> std::path::PathBuf {
    static ROOT: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();
    ROOT.get_or_init(|| {
        let base = std::env::temp_dir().join(format!("pi-n-tests-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&base);
        std::env::set_var("PI_N_DATA_DIR", &base);
        base
    })
    .clone()
}
