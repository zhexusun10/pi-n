//! Resolve one immutable branch delta while the selected Pi entry, the Run
//! events and the attempt's original output are all available.
use super::*;
use std::path::Path;

fn planner_log(root: &Path, plan: &str) -> Option<std::io::BufReader<fs::File>> {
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
    Some(std::io::BufReader::new(fs::File::open(log).ok()?))
}

// A regular opening has no queue receipt. The attempt's start time narrows
// the search to its log. Pi's actual user frame identifies the opening even
// if an extension changed the submitted goal to match a different turn.
fn opening_attempt<'a>(
    state: &'a Snapshot,
    root: &Path,
    prior: &PlannerBranch,
    selected: Option<u64>,
    text: &str,
) -> ApiResult<Option<&'a str>> {
    fn clean(s: &str) -> &str {
        crate::attachment_inputs::strip_leading_managed_mentions(s.trim())
    }
    let target = clean(text);
    let mut starts = std::collections::BTreeMap::new();
    let mut goals = BTreeSet::new();
    for event in &state.events {
        let Some(id) = event.planner_id() else {
            continue;
        };
        if prior.removed_planning_ids.contains(id) {
            continue;
        }
        let start = starts.entry(id).or_insert(None);
        if let Some(summary) = event.planning_summary() {
            *start = start.or(summary.created_at);
            if summary
                .goal
                .as_deref()
                .is_some_and(|goal| clean(goal) == target)
            {
                goals.insert(id);
            }
        }
    }

    if let Some(at) = selected {
        // Old attempts may lack a start time. Keep them eligible for an
        // exact match, including when no two summaries can be ordered.
        let latest = starts
            .values()
            .flatten()
            .copied()
            .filter(|start| *start <= at)
            .max();
        let mut exact = None;
        let mut checked = false;
        for (id, start) in starts {
            if start.is_some() && start != latest {
                goals.remove(id);
                continue;
            }
            let Some(opening) =
                planner_log(root, id).and_then(crate::session_branch::planner_opening_timestamp)
            else {
                continue;
            };
            checked = true;
            goals.remove(id);
            if opening == at && exact.replace(id).is_some() {
                return Err(ApiError::conflict(
                    "Multiple Planner attempts claim the selected opening",
                ));
            }
        }
        if exact.is_some() {
            return Ok(exact);
        }
        // Only a turn with no saved opening and no conflicting time can
        // fall back to its original goal.
        if (checked || latest.is_some()) && goals.len() != 1 {
            return Err(ApiError::conflict(
                "Cannot align the selected Planner opening with its saved attempt",
            ));
        }
    }
    Ok(if goals.len() == 1 {
        goals.first().copied()
    } else {
        None
    })
}

pub(super) fn resolve_cut(
    state: &Snapshot,
    root: &Path,
    branch: Option<&crate::session_branch::UserBranch>,
    text: &str,
    first_turn: bool,
) -> ApiResult<Option<PlannerCut>> {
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
        let Some(id) = opening_attempt(state, root, &prior, timestamp, text)? else {
            return Ok(None);
        };
        PlannerEditTarget::Attempt(id)
    };
    let mut cut = prior
        .cut(&state.events, target)
        .ok_or_else(|| ApiError::conflict("The selected Planner turn is no longer active"))?;
    if let Some(prefix) = cut.prefix.as_mut().filter(|p| p.end_offset.is_none()) {
        // Existing sessions and a crash between append and the consumption event.
        prefix.end_offset = planner_log(root, &prefix.planning_id).and_then(|log| {
            crate::session_branch::planner_steer_offset(log, &prefix.request_id, timestamp)
        });
    }
    Ok(Some(cut))
}
