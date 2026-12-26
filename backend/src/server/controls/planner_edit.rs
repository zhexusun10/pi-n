//! Select one Pi user on the active Run branch. The session supplies its
//! ancestry; only its own attempt log (or a persisted consumption cursor)
//! can attest to the byte boundary. Do all of this before appending a marker.
use super::*;
use crate::path_safety::real_child_path;
use crate::session_branch::{
    self, LegacyPlannerSteers, OutputUserTurn, PlannerFrame, PlannerUser, UserBranch,
};
use std::{collections::BTreeMap, path::Path};

#[derive(Default)]
struct Attempt<'a> {
    start: Option<u64>,
    goal: Option<&'a str>,
    review: bool,
}

fn attempts<'a>(state: &'a Snapshot, prior: &PlannerBranch) -> ApiResult<BTreeMap<&'a str, Attempt<'a>>> {
    let mut attempts = BTreeMap::new();
    for event in &state.events {
        let Some(id) = event.planner_id() else { continue };
        // A submission can predate the first summary; it orders the cut,
        // but cannot on its own grant read access to an attempt directory.
        if !prior.planning_active(id) || matches!(event.kind, EventKind::PlannerSteerSubmitted { .. }) {
            continue;
        }
        let attempt = attempts.entry(id).or_insert_with(Attempt::default);
        attempt.review |= matches!(event.kind, EventKind::PlannerReviewStarted { .. });
        if let Some(summary) = event.planning_summary() {
            if summary.planning_id != id
                || summary.run_id.as_ref().is_some_and(|owner| *owner != state.run_id)
            {
                return Err(ApiError::conflict("Planner attempt belongs to another Run"));
            }
            attempt.start = attempt.start.or(summary.created_at);
            attempt.goal = attempt.goal.or(summary.goal.as_deref());
        }
        if let EventKind::Created { goal, .. } | EventKind::PlanningStarted { goal, .. } = &event.kind {
            attempt.goal = attempt.goal.or(Some(goal));
        }
    }
    Ok(attempts)
}

fn frames(
    runtime: &Runtime,
    id: &str,
    prior: &PlannerBranch,
    receipts: &LegacyPlannerSteers,
) -> ApiResult<Option<Vec<PlannerFrame>>> {
    if !is_valid_planning_id(id)
        || runtime.store.run_for_planning_id(id)?.is_some_and(|run| run != runtime.state.run_id)
    {
        return Err(ApiError::conflict("Invalid Planner attempt owner"));
    }
    let root = &runtime.root;
    let dir = root.join("planning").join(id);
    // Some old Runs have no sidecars. Never use a redirected or foreign file
    // as either a log or evidence that the log is missing.
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Owner {
        run_id: String,
        planning_id: Option<String>,
    }
    for name in ["summary.json", "request.json"] {
        if let Some(path) = real_child_path(root, &dir.join(name), true)? {
            let file = fs::File::open(path).map_err(ApiError::internal)?;
            let owner: Owner = serde_json::from_reader(BufReader::new(file))
                .map_err(|_| ApiError::conflict("Invalid Planner attempt record"))?;
            if owner.run_id != runtime.state.run_id || owner.planning_id.is_some_and(|plan| plan != id) {
                return Err(ApiError::conflict("Planner record belongs to another attempt"));
            }
        }
    }
    let Some(log) = real_child_path(root, &dir.join("planner.jsonl"), true)? else {
        return Ok(None);
    };
    let file = fs::File::open(log).map_err(ApiError::internal)?;
    let limit = prior.end_offset(id).unwrap_or(u64::MAX);
    session_branch::planner_user_frames(BufReader::new(file.take(limit)), receipts)
        .map(Some)
        .map_err(ApiError::conflict)
}

fn session(runtime: &Runtime, repository: &Path) -> ApiResult<Option<(PathBuf, String, PathBuf)>> {
    let state = &runtime.state;
    let root = &runtime.root;
    let first = state
        .events
        .iter()
        .find_map(Event::planner_id)
        .or(state.planning_id.as_deref())
        .filter(|id| is_valid_planning_id(id))
        .ok_or("No persisted Planner conversation")?;
    let attempt = root.join("planning").join(first);
    let workspace = real_child_path(root, &attempt.join("planner-workspace"), true)?
        .map(fs::read_to_string)
        .transpose()
        .map_err(ApiError::internal)?
        .map(PathBuf::from)
        .unwrap_or_else(|| repository.to_owned());
    let (directory, session) = planner_session_for_workspace(root, repository, &workspace, state)?;
    let Some((_, _, header)) = session else { return Ok(None) };
    let cwd = header["cwd"].as_str().ok_or("Missing Planner cwd")?;
    Ok(Some((directory, state.run_id.clone(), PathBuf::from(cwd))))
}

/// Request identity is scoped to its submission, not to the last matching
/// status or to the order in which users reached the model.
fn receipt<'a>(
    state: &'a Snapshot,
    prior: &PlannerBranch,
    user: &PlannerUser,
) -> ApiResult<Option<(&'a str, Option<u64>)>> {
    let Some(id) = user.request_id.as_ref() else { return Ok(None) };
    if Uuid::parse_str(id).is_err() {
        return Err(ApiError::conflict("Invalid Planner request identity"));
    }
    let mut owner = None;
    let mut offset = None;
    for event in &state.events {
        match &event.kind {
            EventKind::PlannerSteerSubmitted { planning_id, request_id, receipt_in_metadata, .. }
                if request_id == id =>
            {
                if owner.replace(planning_id.as_str()).is_some()
                    || !prior.input_active(event.sequence)
                    || *receipt_in_metadata == user.legacy
                {
                    return Err(ApiError::conflict("Invalid Planner submission"));
                }
            }
            EventKind::PlannerSteerStatus { planning_id, request_id, status, user_turn_offset, .. }
                if request_id == id =>
            {
                if owner != Some(planning_id.as_str()) {
                    return Err(ApiError::conflict("Conflicting Planner receipt"));
                }
                if *status == DeliveryStatus::Consumed {
                    if offset.is_some() && offset != *user_turn_offset {
                        return Err(ApiError::conflict("Conflicting Planner cursors"));
                    }
                    offset = *user_turn_offset;
                }
            }
            _ => {}
        }
    }
    let owner = owner.ok_or("The selected Planner request does not belong to this Run")?;
    if DeliveryTarget::Planner(owner)
        .request(id)
        .status(state)
        .is_none_or(DeliveryStatus::excluded_from_prompt)
    {
        return Err(ApiError::conflict("The selected Planner request was not delivered"));
    }
    Ok(Some((owner, offset)))
}

pub(super) fn prepare(
    runtime: &Runtime,
    repository: &Path,
    text: &str,
    mut selector: Option<OutputUserTurn>,
    selected_version: Option<usize>,
) -> ApiResult<(Option<UserBranch>, PlannerCut)> {
    let state = &runtime.state;
    let prior = state.planner_branch();
    let attempts = attempts(state, &prior)?;
    let receipts = session_branch::legacy_planner_steers(state);
    let cut = |target| {
        prior
            .cut(&state.events, target)
            .ok_or_else(|| ApiError::conflict("The selected Planner turn is no longer active"))
    };
    let Some((directory, id, cwd)) = session(runtime, repository)? else {
        // Preflight can fail before Pi creates a conversation. There is no
        // inline user to select, just the Run's recorded opening.
        let saved_opening = selected_version.is_some()
            && state.events.iter().any(|e| {
                matches!(
                    &e.kind, EventKind::PlannerConversationEdited { old_instruction, first_turn: true, .. }
                        if old_instruction == text
                )
            });
        if selector.is_some() || (text != state.original_goal.trim() && !saved_opening) {
            return Err(ApiError::conflict("No persisted Pi session for this Planner turn"));
        }
        for id in attempts.keys() {
            if frames(runtime, id, &prior, &receipts)?.is_some_and(|rows| !rows.is_empty()) {
                return Err(ApiError::conflict("Missing Planner Pi session"));
            }
        }
        return Ok((None, cut(PlannerEditTarget::Opening)?));
    };

    let mut source = None;
    if let Some(target) = &mut selector {
        if let Some((plan, offset)) = target.planner_source.take() {
            if !attempts.contains_key(plan.as_str())
                || prior.end_offset(&plan).is_some_and(|end| offset >= end)
            {
                return Err(ApiError::conflict("Planner cursor is outside the active Run"));
            }
            let rows = frames(runtime, &plan, &prior, &receipts)?;
            if let Some(rows) = &rows {
                target.bind_planner_frame(rows, offset, text).map_err(ApiError::conflict)?;
            }
            source = Some(Cursor { plan, offset, rows });
        }
    }
    let selecting_version = selected_version.is_some() && selector.is_none();
    let branch =
        session_branch::prepare_planner_user_branch(&directory, &id, &cwd, text, selector, &receipts)?;
    if !branch.active {
        if !selecting_version {
            return Err(ApiError::conflict("The selected Planner user is no longer active"));
        }
        // Selecting a saved version reuses its parent. Cut the replacement,
        // not the already abandoned attempt that supplied the selected text.
        let mut saved = state.events.iter().filter(|event| {
            matches!(&event.kind,
                EventKind::PlannerConversationEdited {
                    old_instruction, from_message_timestamp, from_occurrence, first_turn, ..
                } if old_instruction == text && *first_turn == branch.first_user_turn
                    && from_message_timestamp.is_none_or(|at| Some(at) == branch.selected_timestamp)
                    && from_occurrence.is_none_or(|n| n == branch.selected_occurrence)
            )
        });
        let edit = saved.next().ok_or("No matching Planner version")?;
        if saved.next().is_some() {
            return Err(ApiError::conflict("Ambiguous Planner version"));
        }
        let target = if branch.first_user_turn {
            PlannerEditTarget::Opening
        } else {
            PlannerEditTarget::Replacement(edit.sequence)
        };
        return Ok((Some(branch), cut(target)?));
    }
    let target = resolve(runtime, attempts, &prior, &receipts, &branch, source, text)?;
    let planner_cut = cut(target)?;
    Ok((Some(branch), planner_cut))
}

/// Read a supplied source only once. If the file is gone, only an exact
/// persisted consumption can still prove this position.
struct Cursor {
    plan: String,
    offset: u64,
    rows: Option<Vec<PlannerFrame>>,
}

fn resolve<'a>(
    runtime: &Runtime,
    attempts: BTreeMap<&'a str, Attempt<'_>>,
    prior: &PlannerBranch,
    receipts: &LegacyPlannerSteers,
    branch: &'a UserBranch,
    mut source: Option<Cursor>,
    text: &str,
) -> ApiResult<PlannerEditTarget<'a>> {
    fn clean(text: &str) -> &str {
        crate::attachment_mentions::strip_leading_managed_mentions(text.trim())
    }
    let state = &runtime.state;
    let user = branch.planner_user.as_ref().ok_or("Missing Pi user")?;
    let request = receipt(state, prior, user)?;
    let at = user.timestamp;
    let latest =
        attempts.values().filter_map(|p| p.start).filter(|&start| at.is_some_and(|time| start <= time)).max();
    let mut found = None;
    let mut missing = Vec::new();
    let cursor = source.as_ref().map(|s| s.offset);
    let consumed = request.and_then(|(_, offset)| offset);
    if matches!((cursor, consumed), (Some(a), Some(b)) if a != b) {
        return Err(ApiError::conflict("Planner cursor contradicts its consumption receipt"));
    }
    let first = state.events.iter().filter_map(Event::planner_id).find(|id| attempts.contains_key(id));
    for (plan, attempt) in attempts {
        if source.as_ref().is_some_and(|s| s.plan != plan)
            || request.is_some_and(|(owner, _)| owner != plan)
            || (at.is_some() && attempt.start.is_some() && attempt.start != latest)
        {
            continue;
        }
        let rows = match &mut source {
            Some(cursor) => cursor.rows.take(),
            None => frames(runtime, plan, prior, receipts)?,
        };
        // An earlier active user inside this same attempt cannot disappear
        // merely because an opening frame is missing from its log.
        let can_open = !attempt.review
            && branch.previous_user.as_ref().is_none_or(|previous| {
                Some(plan) != first
                    && !matches!((previous.timestamp, attempt.start), (Some(at), Some(start)) if at > start)
            });
        let Some(rows) = rows else {
            if let Some(offset) = consumed {
                found = Some((plan, Some(offset)));
            } else if can_open
                && source.is_none()
                && request.is_none()
                && prior.end_offset(plan).is_none()
                && attempt.goal.is_some_and(|goal| clean(goal) == clean(text))
            {
                missing.push(plan);
            }
            continue;
        };
        for row in rows {
            if &row.user != user || cursor.or(consumed).is_some_and(|at| row.offset != at) {
                if row.entry_id.as_ref() == Some(&branch.selected_id) {
                    return Err(ApiError::conflict("Contradictory Planner entry identity"));
                }
                continue;
            }
            if row.entry_id.as_ref().is_some_and(|id| id != &branch.selected_id) {
                continue;
            }
            // Only the first, unqueued user opens an attempt. Later users
            // include ordinary extension sendUserMessage follow-ups.
            let inline = (!row.opening || attempt.review).then_some(row.offset);
            if inline.is_none() && !can_open {
                return Err(ApiError::conflict("Planner opening contradicts its active Pi path"));
            }
            if found.replace((plan, inline)).is_some() {
                return Err(ApiError::conflict("Ambiguous Planner user frame"));
            }
        }
    }
    let (plan, offset) = match (found, missing.as_slice()) {
        (Some(found), _) => found,
        (None, [plan]) => (*plan, None),
        _ => return Err(ApiError::conflict("Cannot align the selected Pi user with its Planner attempt")),
    };
    if let Some(at) = offset.or(cursor) {
        if state.events.iter().any(|event| {
            matches!(&event.kind,
                EventKind::PlannerSteerStatus { planning_id, request_id, status: DeliveryStatus::Consumed,
                    user_turn_offset: Some(consumed), .. }
                    if planning_id == plan && *consumed == at && Some(request_id) != user.request_id.as_ref()
            )
        }) {
            return Err(ApiError::conflict("Another Planner request owns this cursor"));
        }
    }
    Ok(match offset {
        Some(end_offset) if !branch.first_user_turn => PlannerEditTarget::Inline {
            planning_id: plan,
            request_id: user.request_id.as_deref(),
            end_offset,
            retained: &branch.retained_requests,
        },
        Some(_) => return Err(ApiError::conflict("Planner inline user has no opening")),
        None if branch.first_user_turn => PlannerEditTarget::Opening,
        None => {
            // A failed replacement may first reach Pi in a later Continue.
            // Retire its original submission only for the user immediately
            // following that edit's marker, never for a later equal prompt.
            state.planner_edit_for_attempt(plan)
                .filter(|(edit, _)| prior.input_active(edit.sequence)
                    && edit.input.marker.as_ref().is_some_and(|(_, marker)|
                        branch.follows_planner_marker(marker)))
                .map_or(PlannerEditTarget::Attempt(plan), |(edit, _)| {
                    PlannerEditTarget::Replacement(edit.sequence)
                })
        }
    })
}
