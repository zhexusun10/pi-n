//! The wire family, exact contract and installed release are distinct.
//! Hash declarations and observable rules, not the Git tree or generated files.
use super::{branch_status, commands, file_changes, project_discovery, Bootstrap};
use crate::{model::RunPhase, wire_contract};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::OnceLock;

pub const API_MAJOR: u16 = 1;
pub(super) const MAX_REQUEST_BYTES: usize = 32 * 1024 * 1024;
pub(super) const MAX_TERMINAL_STREAM_BYTES: usize = 4096;

pub fn application_version() -> &'static str {
    static PACKAGE: OnceLock<Value> = OnceLock::new();
    let package = PACKAGE.get_or_init(|| {
        serde_json::from_str(include_str!("../../../package.json")).expect("package.json")
    });
    package["version"].as_str().expect("package.json version")
}

fn declarations() -> impl Iterator<Item = String> {
    use ts_rs::TS;
    use crate::{engine, file_changes as changes, runtime, workspace};
    wire_contract::declarations().into_iter().chain([
        crate::session_branch::conversation::Checkpoint::decl(),
        Bootstrap::decl(),
        super::graph_config::SettingsResult::decl(),
        crate::native::HostPreflight::decl(),
        crate::environment::Capabilities::decl(),
        workspace::WorkspaceDirectory::decl(),
        workspace::PickResult::decl(),
        workspace::HostFolder::decl(),
        workspace::FolderPage::decl(),
        branch_status::BranchStatus::decl(),
        project_discovery::SkillItem::decl(),
        runtime::ManualNodeConfirmation::decl(),
        runtime::ManualNodeRequest::decl(),
        runtime::ManualNodePreview::decl(),
        engine::ParkedAgentStatus::decl(),
        engine::BackgroundServiceStatus::decl(),
        engine::ResidentProcessStatus::decl(),
        engine::ResidentReleaseScope::decl(),
        engine::ResidentReleaseResult::decl(),
        changes::FileChangeItem::decl(),
        changes::FileChangeSummary::decl(),
        changes::local::LocalChanges::decl(),
        changes::file_diff::DiffLineKind::decl(),
        changes::file_diff::FileDiffLine::decl(),
        changes::file_diff::FileDiffResult::decl(),
        file_changes::FileChangesPage::<'static>::decl(),
    ])
}

// ts-rs can insert rustdoc between fields. Comments, CRLF, ordering of
// separate declarations and the application version do not change the binding.
fn signature(decl: &str) -> String {
    let mut docs = false;
    decl.lines().filter_map(|line| {
        let line = line.trim();
        if line.starts_with("/**") {
            docs = true;
        }
        if docs {
            docs = !line.ends_with("*/");
            return None;
        }
        (!line.is_empty()).then_some(line)
    }).collect::<Vec<_>>().join(" ")
}

fn descriptor() -> Value {
    let mut types: Vec<_> = declarations().map(|d| signature(&d)).collect();
    types.sort_unstable();
    json!({
        "manifest": commands::wire_manifest(),
        "types": types,
        "phases": RunPhase::ALL,
        "transcript": crate::transcript::descriptor(),
        "maxHydrateRanges": wire_contract::MAX_HYDRATE_RANGES,
        "maxHydrateRawBytes": wire_contract::MAX_HYDRATE_RAW_BYTES,
    })
}

fn fingerprint(document: &Value) -> String {
    let bytes = serde_json::to_vec(document).expect("JSON API descriptor");
    format!("{:x}", Sha256::digest(bytes))
}

pub(super) fn contract_id() -> &'static str {
    static ID: OnceLock<String> = OnceLock::new();
    ID.get_or_init(|| fingerprint(&descriptor()))
}

pub fn browser_api_media_type() -> &'static str {
    static MEDIA: OnceLock<String> = OnceLock::new();
    MEDIA.get_or_init(|| format!("application/vnd.pi-n.v{API_MAJOR}.{}+json", contract_id()))
}

/// This is the single reviewed binding, deliberately not a generated output.
/// A modified checkout can still export its candidate for review, but cannot
/// start a server or recover data as the reviewed protocol by accident.
pub fn verify_binding() -> Result<(), String> {
    crate::execution_contract::verify_binding()?;
    let reviewed = include_str!("../../../api-contract.lock").trim();
    let actual = browser_api_media_type();
    if actual != reviewed {
        return Err(format!("Unreviewed Pi^n API contract: {actual}. Check the generated bindings and api-contract.lock before starting the backend."));
    }
    Ok(())
}

pub fn typescript() -> String {
    wire_contract::render_typescript(
        commands::contracts(), declarations().chain([commands::input::typescript()]),
        API_MAJOR, contract_id(), browser_api_media_type(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn contract_tracks_behavior_and_dtos_not_release_or_documentation() {
        verify_binding().unwrap();
        let original = descriptor();
        assert_eq!(fingerprint(&original), contract_id());
        assert_eq!(signature("type X = { \r\n/**\r\n * docs\r\n */\r\n a: string };"), "type X = { a: string };");
        assert!(original["manifest"].get("applicationVersion").is_none());
        assert!(original["manifest"].get("browserMediaType").is_none());
        for field in ["policy", "input", "result", "view", "route", "retry", "compactProjection", "httpRetention"] {
            let mut changed = original.clone();
            let row = changed["manifest"]["commands"].as_array_mut().unwrap()
                .iter_mut().find(|row| row["command"] == "control").unwrap();
            assert!(row.get(field).is_some());
            row[field] = json!("different");
            assert_ne!(fingerprint(&changed), contract_id(), "{field}");
        }
        let mut changed = original.clone();
        changed["transcript"]["version"] = json!(999);
        assert_ne!(fingerprint(&changed), contract_id());
        let mut changed = original;
        changed["types"][0] = json!("type Changed = string;");
        assert_ne!(fingerprint(&changed), contract_id());
    }
}
