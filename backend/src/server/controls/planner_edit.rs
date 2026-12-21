//! Resolve one immutable branch delta while the selected Pi entry, the Run
//! events and the attempt's original output are all available.
use super::*;
use std::path::Path;

fn legacy_offset(root: &Path, plan: &str, request: &str, timestamp: Option<u64>) -> Option<u64> {
    // Compatibility for existing sessions and a crash after append but before
    // the consumption event. New receipts avoid a file scan under the Run lock.
    if !is_valid_planning_id(plan) {
        return None;
    }
    let root = root.join("planning").canonicalize().ok()?;
    let log =
        crate::path_safety::real_child_path(&root, &root.join(plan).join("planner.jsonl"), true)
            .ok()??;
    if !log.is_file() {
        return None;
    }
    let file = fs::File::open(log).ok()?;
    crate::session_branch::planner_steer_offset(std::io::BufReader::new(file), request, timestamp)
}

// A regular Planner turn has no queue receipt. Pick the attempt that was
// open at the Pi timestamp. Old sessions can lack start times, in which
// case only an unambiguous matching goal can establish the source.
fn opening_attempt<'a>(
    state: &'a Snapshot,
    prior: &PlannerBranch,
    selected: Option<u64>,
    text: &str,
) -> Option<&'a str> {
    fn clean(s: &str) -> &str {
        crate::attachment_inputs::strip_leading_managed_mentions(s.trim())
    }
    let target = clean(text);
    let mut matches = BTreeSet::new();
    let mut latest = None;
    for event in &state.events {
        let Some(summary) = event.planning_summary() else {
            continue;
        };
        let id = summary.planning_id.as_str();
        if prior.removed_planning_ids.contains(id) {
            continue;
        }
        if let (Some(at), Some(start)) = (selected, summary.created_at) {
            if start > at {
                continue;
            }
            if latest.is_none_or(|(time, _)| start > time) {
                latest = Some((start, id));
            }
        }
        if summary
            .goal
            .as_deref()
            .is_some_and(|goal| clean(goal) == target)
        {
            matches.insert(id);
        }
    }
    if let Some((_, id)) = latest {
        if matches.contains(id) {
            return Some(id);
        }
    }
    if matches.len() == 1 {
        return matches.first().copied();
    }
    None
}

pub(super) fn resolve_cut(
    state: &Snapshot,
    root: &Path,
    branch: Option<&crate::session_branch::PreparedBranch>,
    text: &str,
    first_turn: bool,
) -> Option<PlannerCut> {
    let prior = state.planner_branch();
    let timestamp = branch.and_then(|row| row.selected_timestamp);
    let target = if first_turn {
        PlannerEditTarget::Opening
    } else if let Some(steer) = branch.and_then(|row| row.planner_steer.as_ref()) {
        PlannerEditTarget::Steer {
            request_id: &steer.request_id,
            retained: &steer.retained_requests,
        }
    } else {
        PlannerEditTarget::Attempt(opening_attempt(state, &prior, timestamp, text)?)
    };
    let mut cut = prior.cut(&state.events, target)?;
    if let Some(prefix) = cut.prefix.as_mut().filter(|p| p.end_offset.is_none()) {
        prefix.end_offset = legacy_offset(root, &prefix.planning_id, &prefix.request_id, timestamp);
    }
    Some(cut)
}
