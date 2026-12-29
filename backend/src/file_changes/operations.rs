//! File observations taken while Pi is waiting at a tool boundary. The same
//! record supplies the summary counts and the transcript's immutable patch.
use super::{
    build_tool_change_items, file_diff, git_blob_oid_hex, materialize_operation_item,
    operation_snapshot_item, FileChangeItem, OperationFileSnapshot, MAX_OPERATION_SNAPSHOT_BYTES,
    MAX_OPERATION_SNAPSHOT_FILE_BYTES, MAX_OPERATION_SNAPSHOT_PATHS,
};
use crate::model::Actor;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    io::Read,
    path::Path,
};

pub(crate) const FIELD: &str = "piNFileEvidence";
pub(crate) const INCOMPLETE: &str = "piNFileCoverageIncomplete";
pub(crate) const MUTATION_APPLIED: &str = "piNFileMutationApplied";

// The RPC adapter emits this bit only for an executed write/edit whose
// result filter failed. Its error is real, but the file was not rolled back.
pub(crate) fn operation_failed(event: &Value) -> bool {
    if event[MUTATION_APPLIED] == true
        && matches!(event["toolName"].as_str(), Some("write" | "edit"))
    {
        return false;
    }
    event["isError"] == true
}

// Both the execution event and the duplicate toolResult carry the launch
// receipt. Keep the original command pending for its eventual terminal event.
pub(super) fn is_background_receipt(event: &Value) -> bool {
    let (tool, details) = match event["type"].as_str() {
        Some("tool_execution_end") => (&event["toolName"], &event["result"]["details"]),
        Some("message_end" | "message") if event["message"]["role"] == "toolResult" => {
            (&event["message"]["toolName"], &event["message"]["details"])
        }
        _ => return false,
    };
    // Code Mode exposes the launch in the transcript. Settling the script
    // ID here would mask incomplete evidence if its RPC owner is later lost.
    matches!(tool.as_str(), Some("bash" | "codemode")) && details["backgroundStatus"] == "launched"
}

pub(super) const SOURCE: &str = "operation";
// Internal provenance for measured patches. The public row is still an
// operation, but the outer checkout neither owns nor snapshots these paths.
pub(super) const LINKED_SOURCE: &str = "linked-worktree-operation";

pub(super) fn is_linked(row: &FileChangeItem) -> bool {
    super::review_source(row).or(row.source.as_deref()) == Some(LINKED_SOURCE)
}

/// Only a registered checkout of this repository can override the outer
/// ignore rules. Check its own index and excludes while it still exists.
pub(super) fn linked_file(root: &Path, path: &str) -> bool {
    let relative = Path::new(path);
    if file_diff::validate_relative_diff_path(path).is_err() {
        return false;
    }
    let Some(parent) = relative
        .ancestors()
        .skip(1)
        .take_while(|dir| !dir.as_os_str().is_empty())
        .find(|dir| root.join(dir).join(".git").exists())
    else {
        return false;
    };
    let dir = root.join(parent);
    if !matches!(
        crate::path_safety::real_child_path(root, &dir.join(".git"), true),
        Ok(Some(_))
    ) {
        return false;
    }
    let (Ok(outer), Ok(inner)) = (git2::Repository::open(root), git2::Repository::open(&dir)) else {
        return false;
    };
    if !inner.is_worktree() || !crate::path_identity::same_path(outer.commondir(), inner.commondir()) {
        return false;
    }
    let Ok(link) = git2::Worktree::open_from_repository(&inner) else {
        return false;
    };
    if !crate::path_identity::same_path(link.path(), &dir) {
        return false;
    }
    let name = relative.strip_prefix(parent).expect("ancestor of path");
    inner.index().is_ok_and(|index| index.get_path(name, 0).is_some())
        || (!crate::workspace::is_generated_artifact(name)
            && matches!(inner.is_path_ignored(name), Ok(false)))
}

// An observed change without a complete patch. Git can establish a net
// reversal, but a missing baseline must not discard the observation.
pub(super) const PARTIAL_SOURCE: &str = "bash-partial";

pub(super) fn is_partial(item: &FileChangeItem) -> bool {
    item.source.as_deref() == Some(PARTIAL_SOURCE)
}

const MAX_PENDING_TOOLS: usize = 8;
const MAX_PATCH_BYTES_PER_TOOL: usize = 64 * 1024;

#[derive(Serialize, Deserialize)]
pub(super) struct Change<P = file_diff::ParsedFileDiff> {
    pub item: FileChangeItem,
    pub patch: Option<P>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub net: Option<NetChange<P>>,
}

/// The first tool ID ties a replacement to the same continuous sequence on replay.
#[derive(Serialize, Deserialize)]
pub(super) struct NetChange<P = file_diff::ParsedFileDiff> {
    pub first: String,
    pub item: Option<FileChangeItem>,
    pub patch: Option<P>,
}

struct Origin {
    first: String,
    before: OperationFileSnapshot,
    last_oid: Option<String>,
}

pub(super) fn bounded_patch(
    patch: file_diff::ParsedFileDiff,
    remaining: &mut usize,
) -> Option<file_diff::ParsedFileDiff> {
    let len = serde_json::to_vec(&patch).ok()?.len();
    *remaining = remaining.checked_sub(len)?;
    Some(patch)
}

/// A missing path had no usable observation. A null value means that the
/// path has no independent change, including a source paired with its move target.
pub(super) type Observations<P = file_diff::ParsedFileDiff> = BTreeMap<String, Option<Change<P>>>;

type Paths = BTreeMap<String, (FileChangeItem, Option<OperationFileSnapshot>)>;
// Only changed files retain bytes until tool_execution_end. Both halves of
// each sample use the per-tool byte budget; accepting it never rereads the file.
type Sample = (FileChangeItem, OperationFileSnapshot, OperationFileSnapshot);
type SampledPaths = BTreeMap<String, Option<Sample>>;

#[derive(Default)]
struct PendingEvidence {
    paths: Paths,
    ambiguous: std::collections::HashSet<String>,
    removals: BTreeMap<String, OperationFileSnapshot>,
    removal_dirs: Vec<String>,
    renames: Vec<(String, String)>,
    incomplete: bool,
    background: bool,
    sampling: bool,
}

#[derive(Default)]
pub(crate) struct ToolEvidence {
    pending: HashMap<String, PendingEvidence>,
    finished: HashMap<String, SampledPaths>,
    complete: std::collections::HashSet<String>,
    origins: HashMap<String, Origin>,
    origin_bytes: usize,
}

fn probe(root: &Path, item: &FileChangeItem, budget: &mut usize) -> Option<OperationFileSnapshot> {
    // Even without a patch, Bash outputs can prove changes in length or
    // sampled bytes. Other callers require the complete contents.
    probe_file(
        root,
        &item.path,
        budget,
        MAX_OPERATION_SNAPSHOT_FILE_BYTES,
        super::is_candidate(item),
    )
}

pub(super) fn probe_with_limit(
    root: &Path,
    path: &str,
    budget: &mut usize,
    file_limit: u64,
) -> Option<OperationFileSnapshot> {
    probe_file(root, path, budget, file_limit, false)
}

fn probe_file(
    root: &Path,
    path: &str,
    budget: &mut usize,
    file_limit: u64,
    allow_partial: bool,
) -> Option<OperationFileSnapshot> {
    file_diff::validate_relative_diff_path(path).ok()?;
    // Reject symlinked descendants and special files before opening anything.
    let Some(target) = crate::path_safety::real_child_path(root, &root.join(path), true).ok()?
    else {
        return Some(missing_file());
    };
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let mut file = options.open(target).ok()?;
    let meta = file.metadata().ok()?;
    let limit = file_limit.min(*budget as u64);
    if !meta.is_file() {
        return None;
    }
    let (fingerprint, bytes) = if meta.len() <= limit {
        let mut bytes = Vec::with_capacity(meta.len() as usize);
        (&mut file).take(limit + 1).read_to_end(&mut bytes).ok()?;
        if bytes.len() as u64 != meta.len() {
            return None;
        }
        *budget -= bytes.len();
        (Some(git_blob_oid_hex(&bytes)), Some(bytes))
    } else if allow_partial {
        let fingerprint = budget.checked_sub(2 * super::EDGE_SAMPLE).and_then(|remaining| {
            *budget = remaining;
            super::edge_fingerprint(&mut file, &meta, false)
        });
        (fingerprint, None)
    } else {
        return None;
    };
    let after = file.metadata().ok()?;
    if after.len() != meta.len() || after.modified().ok()? != meta.modified().ok()? {
        return None;
    }
    Some(OperationFileSnapshot {
        exists: true,
        file_len: Some(meta.len()),
        fingerprint,
        bytes,
    })
}

fn missing_file() -> OperationFileSnapshot {
    OperationFileSnapshot {
        exists: false,
        file_len: None,
        fingerprint: None,
        bytes: Some(Vec::new()),
    }
}

fn simple_shell_program(command: &str) -> Option<&str> {
    if command.contains(['$', '`', ';', '|', '&', '(', ')', '\n']) {
        return None;
    }
    command
        .trim_start_matches(super::bash_candidates::is_shell_blank)
        .split(|c| super::bash_candidates::is_shell_blank(c) || matches!(c, '<' | '>'))
        .next()
}

// A path lead is not proof that it covers every output. Scripts, formatters
// and backup-producing options can also write files absent from the command.
fn covers_shell_writes(command: &str, scan: &super::BashChanges) -> bool {
    let Some(program) = simple_shell_program(command).filter(|_| !scan.unresolved_write) else {
        return false;
    };
    matches!(program, "pwd" | "echo" | "printf" | "ls" | "cat" | "true" | "false")
        || (!scan.items.is_empty()
            && matches!(program, "rm" | "unlink" | "tee" | "touch" | "cp" | "mv"))
}

#[cfg(windows)]
fn windows_outputs_overlap(root: &Path, left: &str, right: &str) -> bool {
    if left == right {
        return true;
    }
    // Separators are already normalized. Use Git review's ASCII case folding.
    if !left.eq_ignore_ascii_case(right) {
        return false;
    }
    // Two live files can be distinct in a case-sensitive Windows directory.
    // For missing outputs we cannot disprove a collision before creation.
    let resolve = |path: &str| crate::path_safety::real_child_path(root, &root.join(path), true);
    !matches!((resolve(left), resolve(right)), (Ok(Some(a)), Ok(Some(b))) if a != b)
}

impl ToolEvidence {
    /// False means a simple read-only command needs no post-execution probe.
    pub(crate) fn begin(&mut self, root: &Path, id: &str, tool: &str, args: &Value) -> bool {
        if self.pending.contains_key(id) || self.finished.contains_key(id) {
            return true;
        }
        let alone = self.pending.is_empty();
        let worktree = root.to_string_lossy();
        let mut removal_command = None;
        let (items, incomplete) = if tool == "bash" {
            let command = args["command"].as_str().unwrap_or_default();
            if alone && simple_shell_program(command) == Some("rm") {
                removal_command = Some(command);
            }
            let scan = super::parse_bash_command_changes(command, &worktree, &worktree, None, "");
            let incomplete = !covers_shell_writes(command, &scan);
            if !incomplete && scan.items.is_empty() && !command.contains(['<', '>']) {
                self.complete.insert(id.to_owned());
                return false;
            }
            (scan.items, incomplete)
        } else {
            let items = build_tool_change_items(tool, args, &Default::default(), &worktree, &worktree, None, "");
            let incomplete = items.is_empty();
            (items, incomplete)
        };
        // Code Mode children inherit their script's priority, including
        // native write/edit calls that do not accept a background argument.
        let background = args["background"] == true;
        let mut slots = self.finished.len();
        for pending in self.pending.values_mut() {
            // A second tool can delete an expanded path without naming it.
            pending.removals.clear();
            pending.removal_dirs.clear();
            slots += usize::from(pending.sampling);
        }
        // The sample budget only bounds file contents. Retain candidate names
        // for overlap detection even when a long job yields its snapshot slot.
        let needs_slot = !items.is_empty() || removal_command.is_some();
        if needs_slot && !background && slots >= MAX_PENDING_TOOLS {
            if let Some((_, active)) = self.pending.iter_mut()
                .filter(|(_, p)| p.background && p.sampling)
                .min_by(|(a, _), (b, _)| a.cmp(b))
            {
                for (_, snapshot) in active.paths.values_mut() {
                    *snapshot = None;
                }
                active.incomplete = true;
                active.sampling = false;
                slots -= 1;
            }
        }
        let sampling = needs_slot && slots < MAX_PENDING_TOOLS;
        let mut before = PendingEvidence {
            incomplete: incomplete || (needs_slot && !sampling),
            background,
            sampling,
            ..Default::default()
        };
        let mut budget = sampling.then_some(MAX_OPERATION_SNAPSHOT_BYTES);
        for item in items {
            if item.status == "renamed" {
                if let Some(old_path) = item
                    .old_path
                    .as_ref()
                    .filter(|old| old.as_str() != item.path)
                {
                    let mut source = item.clone();
                    source.path.clone_from(old_path);
                    source.old_path = None;
                    before
                        .renames
                        .push((source.path.clone(), item.path.clone()));
                    self.capture(root, &mut before, source, &mut budget);
                    self.capture(root, &mut before, item, &mut budget);
                }
            } else if operation_snapshot_item(&item) {
                self.capture(root, &mut before, item, &mut budget);
            }
        }
        before.incomplete |= before.paths.len() >= MAX_OPERATION_SNAPSHOT_PATHS
            || before.paths.values().any(|(_, s)| s.is_none());
        if let (Some(command), Some(mut budget)) = (removal_command, budget) {
            let discovered = super::bash_removals::discover(root, command, &worktree);
            let mut all_sampled = true;
            for path in discovered.files {
                if let Some((_, sample)) = before.paths.get(&path) {
                    all_sampled &= sample.is_some();
                    continue;
                }
                if before.paths.len() + before.removals.len() >= MAX_OPERATION_SNAPSHOT_PATHS {
                    all_sampled = false;
                    break;
                }
                if let Some(sample) =
                    probe_with_limit(root, &path, &mut budget, MAX_OPERATION_SNAPSHOT_FILE_BYTES)
                        .filter(|sample| sample.exists)
                {
                    before.removals.insert(path, sample);
                } else {
                    all_sampled = false;
                }
            }
            // Replace directory placeholders after capturing every discovered leaf.
            if all_sampled {
                before.removal_dirs = discovered.covered_dirs;
            }
        }
        self.pending.insert(id.to_owned(), before);
        true
    }

    fn capture(
        &mut self,
        root: &Path,
        before: &mut PendingEvidence,
        item: FileChangeItem,
        budget: &mut Option<usize>,
    ) {
        if before.paths.len() >= MAX_OPERATION_SNAPSHOT_PATHS || before.paths.contains_key(&item.path) {
            return;
        }
        // A checkout diff cannot attribute concurrent writes to either tool.
        for pending in self.pending.values_mut() {
            #[cfg(not(windows))]
            let overlaps = pending.paths.get_mut(&item.path).into_iter();
            #[cfg(windows)]
            let overlaps = pending.paths.values_mut().filter(|(other, _)| {
                windows_outputs_overlap(root, &other.path, &item.path)
            });
            for (other, snapshot) in overlaps {
                *snapshot = None;
                // Replay matches each call's own spelling, not a folded lookup key.
                pending.ambiguous.insert(other.path.clone());
                before.ambiguous.insert(item.path.clone());
            }
        }
        let snapshot = if before.ambiguous.contains(&item.path) {
            None
        } else {
            budget.as_mut().and_then(|remaining| probe(root, &item, remaining))
        };
        before.paths.insert(item.path.clone(), (item, snapshot));
    }

    pub(crate) fn promote_background(&mut self, id: &str) {
        // A steer promotes a script while its children may already be sampling.
        // Only Pi's nested calls have /<ordinal> suffixes in the execution log.
        for (call, pending) in &mut self.pending {
            let child = call.strip_prefix(id).and_then(|s| s.strip_prefix('/')).is_some_and(|s| {
                s.split('/').all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
            });
            if call == id || child {
                pending.background = true;
            }
        }
    }

    pub(crate) fn finish(&mut self, root: &Path, id: &str) {
        let Some(before) = self.pending.remove(id) else {
            return;
        };
        let mut result: SampledPaths = before.ambiguous.into_iter().map(|path| (path, None)).collect();
        let mut budget = MAX_OPERATION_SNAPSHOT_BYTES;
        let expected = before.paths.len();
        let mut samples: BTreeMap<_, _> = before
            .paths
            .into_iter()
            .filter_map(|(path, (item, before))| {
                let before = before?;
                let after = probe(root, &item, &mut budget)?;
                Some((path, (item, before, after)))
            })
            .collect();
        // Neither half of an unmeasured move is independent evidence. Mark
        // both as covered so replay cannot reconstruct it from command text.
        loop {
            let before_count = samples.len();
            for (source, target) in &before.renames {
                if !samples.contains_key(source) || !samples.contains_key(target) {
                    samples.remove(source);
                    samples.remove(target);
                    result.insert(source.clone(), None);
                    result.insert(target.clone(), None);
                }
            }
            if samples.len() == before_count {
                break;
            }
        }
        for path in result.keys() {
            self.forget_origin(path);
        }
        let mut complete = result.is_empty() && !before.incomplete && samples.len() == expected;
        let mut rename_sources = BTreeMap::new();
        for (source, target) in before.renames {
            let (Some((_, source_before, source_after)), Some((_, target_before, target_after))) =
                (samples.get(&source), samples.get(&target))
            else {
                continue;
            };
            if !source_before.exists
                || source_after.exists
                || target_before.exists
                || !target_after.exists
            {
                continue;
            }
            let (_, source_before, _) = samples.remove(&source).expect("sampled move source");
            samples.get_mut(&target).expect("sampled move target").1 = source_before;
            result.insert(source.clone(), None);
            rename_sources.insert(target, source);
        }
        for (path, (mut item, before, after)) in samples {
            item.old_path = rename_sources.remove(&path);
            let changed = if before.bytes.is_none() || after.bytes.is_none() {
                complete = false;
                // Matching samples cannot prove a no-op. Leave the lead
                // available for baseline verification in that case.
                if !super::operation_snapshot_changed(&before, &after) {
                    continue;
                }
                true
            } else {
                item.old_path.is_some() || before.exists != after.exists || before.bytes != after.bytes
            };
            result.insert(path, changed.then_some((item, before, after)));
        }
        if complete {
            self.complete.insert(id.to_owned());
        }
        let mut all_checked = true;
        for (path, old) in before.removals {
            match crate::path_safety::real_child_path(root, &root.join(&path), true) {
                Ok(None) => {
                    let item = super::path_change_item(path.clone(), None, "deleted", None, "");
                    result.insert(path, Some((item, old, missing_file())));
                }
                Ok(Some(_)) => {}
                Err(_) => all_checked = false,
            }
        }
        if all_checked {
            for dir in before.removal_dirs {
                // Keep baseline verification available for a replaced directory.
                if crate::path_safety::real_child_path(root, &root.join(&dir), false)
                    .is_ok_and(|path| path.is_none())
                {
                    result.entry(dir).or_insert(None);
                }
            }
        }
        for (item, before, after) in result.values_mut().flatten() {
            if before.bytes.is_some() && after.bytes.is_some() && linked_file(root, &item.path) {
                item.source = Some(LINKED_SOURCE.into());
            }
        }
        if !result.is_empty() {
            self.finished.insert(id.to_owned(), result);
        }
    }

    pub(crate) fn take(&mut self, id: &str) -> Option<Value> {
        self.pending.remove(id);
        let mut result = Observations::new();
        let mut patch_budget = MAX_PATCH_BYTES_PER_TOOL;
        // Advance origins only for accepted results. A failed write (or a
        // timed-out finish) must not bridge two otherwise unrelated patches.
        for (path, sample) in self.finished.remove(id)? {
            let observation = sample.and_then(|(mut item, before, after)| {
                let (Some(old), Some(new)) = (before.bytes.as_deref(), after.bytes.as_deref()) else {
                    self.forget_origin(&path);
                    let mut item = materialize_operation_item(item, &before, &after, None);
                    // Git can still supply line counts. Without a baseline,
                    // keep the proven change without inventing a patch.
                    item.source = Some(PARTIAL_SOURCE.into());
                    return Some(Change { item, patch: None, net: None });
                };
                let old_path = item.old_path.take();
                let (counts, mut rendered) = file_diff::operation_preview(old, new);
                let mut item = materialize_operation_item(item, &before, &after, Some(counts));
                if item.source.as_deref() != Some(LINKED_SOURCE) {
                    item.source = Some(SOURCE.into());
                }
                if let Some(old_path) = old_path {
                    item.status = "renamed".into();
                    rendered.old_path = Some(old_path.clone());
                    item.old_path = Some(old_path);
                }
                // Reserve space for the panel's net preview before retaining a second tool patch.
                let net = if item.old_path.is_none() {
                    self.net_change(id, &item, &before, &after, &mut patch_budget)
                } else {
                    self.forget_origin(&path);
                    if let Some(old) = &item.old_path {
                        self.forget_origin(old);
                    }
                    None
                };
                let patch = bounded_patch(rendered, &mut patch_budget);
                Some(Change { item, patch, net })
            });
            result.insert(path, observation);
        }
        serde_json::to_value(result).ok()
    }

    fn forget_origin(&mut self, path: &str) {
        if let Some(origin) = self.origins.remove(path) {
            self.origin_bytes -= origin.before.file_len.unwrap_or(0) as usize;
        }
    }

    fn net_change(
        &mut self,
        id: &str,
        item: &FileChangeItem,
        before: &OperationFileSnapshot,
        after: &OperationFileSnapshot,
        budget: &mut usize,
    ) -> Option<NetChange> {
        if let Some(origin) = self.origins.get_mut(&item.path) {
            if origin.last_oid == before.fingerprint && origin.first != id {
                origin.last_oid.clone_from(&after.fingerprint);
                let first = origin.first.clone();
                if origin.before.fingerprint == after.fingerprint {
                    return Some(NetChange {
                        first,
                        item: None,
                        patch: None,
                    });
                }
                let (counts, patch) = file_diff::operation_preview(
                    origin.before.bytes.as_deref()?,
                    after.bytes.as_deref()?,
                );
                let item =
                    materialize_operation_item(item.clone(), &origin.before, after, Some(counts));
                return Some(NetChange {
                    first,
                    item: Some(item),
                    patch: bounded_patch(patch, budget),
                });
            }
            // An intervening writer broke continuity. Its bytes cannot be attributed here.
            self.forget_origin(&item.path);
        }
        let bytes = before.file_len.unwrap_or(0) as usize;
        if self.origins.len() < MAX_OPERATION_SNAPSHOT_PATHS
            && self.origin_bytes + bytes <= MAX_OPERATION_SNAPSHOT_BYTES
        {
            self.origin_bytes += bytes;
            self.origins.insert(
                item.path.clone(),
                Origin {
                    first: id.to_owned(),
                    before: before.clone(),
                    last_oid: after.fingerprint.clone(),
                },
            );
        }
        None
    }

    pub(crate) fn take_complete(&mut self, id: &str) -> bool {
        self.complete.remove(id)
    }

    pub(crate) fn discard(&mut self, id: &str) {
        self.complete.remove(id);
        self.pending.remove(id);
        self.finished.remove(id);
    }
}

/// Project the tool-local row metadata without traversing patch bodies. Keep
/// null observations so a mixed result stays distinct from one path creation.
pub(crate) fn compact_file_changes(event: &serde_json::Map<String, Value>) -> Option<Vec<Value>> {
    let evidence = event.get(FIELD)?.as_object()?;
    Some(
        evidence
            .iter()
            .map(|(path, change)| {
                let Some(item) = change.get("item").and_then(Value::as_object) else {
                    return Value::Null;
                };
                let mut compact = serde_json::Map::new();
                compact.insert(
                    "path".into(),
                    item.get("path")
                        .cloned()
                        .unwrap_or_else(|| Value::String(path.clone())),
                );
                for key in ["oldPath", "status", "additions", "deletions", "source", "contentVersion"] {
                    if let Some(value) = item.get(key) {
                        let value = if key == "source" && value == LINKED_SOURCE {
                            Value::String(SOURCE.into())
                        } else {
                            value.clone()
                        };
                        compact.insert(key.into(), value);
                    }
                }
                Value::Object(compact)
            })
            .collect(),
    )
}

/// Summary replay only needs the item counts and net-change identity. Skip
/// both patch bodies instead of cloning and rebuilding their line arrays.
pub(super) fn read_summary(event: &Value) -> Observations<serde::de::IgnoredAny> {
    event
        .get(FIELD)
        .and_then(|value| Observations::deserialize(value).ok())
        .unwrap_or_default()
}

pub(super) fn read_path(event: &Value, path: &str) -> Option<Option<Change>> {
    Option::<Change>::deserialize(event.get(FIELD)?.get(path)?).ok()
}

pub(super) fn attach_owners(
    mut row: FileChangeItem,
    owner: Option<&Actor>,
    execution_id: &str,
) -> FileChangeItem {
    row.owners = owner.cloned().into_iter().collect();
    row.execution_ids = (!execution_id.is_empty())
        .then(|| execution_id.to_owned())
        .into_iter()
        .collect();
    row
}
