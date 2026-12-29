//! Delete Runs and workspaces and resume deferred cleanup.
use crate::model::RunPhase;
use super::*;

pub(super) fn reset_workspace(service: &Arc<Service>) -> ApiResult<Snapshot> {
    let mut runtime = lock_for_run_switch(service, "Wait for the current operation to finish")?;
    let root = runtime.root.clone();
    let id = runtime.state.run_id.clone();
    let result = runtime.reset_workspace()?;
    drop(runtime);
    // A resident can be waiting for a command receipt. Cleanup owns the
    // retired Run ID, not the Runtime mutex.
    crate::engine::stop_lingering_for_run(&id);
    invalidate_service_cache(&root, Some(&id));
    Ok(result)
}

pub(super) fn clear_history(service: &Arc<Service>) -> ApiResult<()> {
    if service.driving.load(Ordering::SeqCst) || service.planning.load(Ordering::SeqCst) {
        return Err(ApiError::conflict("Wait for the current operation to finish"));
    }
    let receipts = receipt_owner(service)?;
    let gate = construction_gate(service)?;
    let construction = gate.write().map_err(|e| e.to_string())?;
    let mut runtime = service.runtime.lock()?;
    if service.driving.load(Ordering::SeqCst) || service.planning.load(Ordering::SeqCst) {
        return Err(ApiError::conflict("Wait for the current operation to finish"));
    }
    let root = runtime.root.clone();
    // Copy handles out of the registry before taking any child locks.
    let mut children = live_services(&root)?;
    children.retain(|child| !Arc::ptr_eq(child, service));
    children.sort_by_key(|child| Arc::as_ptr(child) as usize);
    children.dedup_by(|a, b| Arc::ptr_eq(a, b));
    let mut child_guards = Vec::with_capacity(children.len());
    for child in &children {
        if child.driving.load(Ordering::SeqCst) || child.planning.load(Ordering::SeqCst) {
            return Err(ApiError::conflict("Cannot clear history while another Run is active"));
        }
        let guard = child.runtime.lock()?;
        if guard.active() {
            return Err(ApiError::conflict("Cannot clear history while another Run is active"));
        }
        child_guards.push(guard);
    }
    let run_ids = runtime.store.runs().map_err(ApiError::internal)?;
    receipts.forget_runs(None, || runtime.clear_history_deferred())?;
    for guard in &mut child_guards {
        guard.forget_deleted_runs(&run_ids)?;
    }
    drop(child_guards);
    drop(runtime);
    drop(construction);
    invalidate_service_cache(&root, None);
    #[cfg(not(feature = "fixture"))]
    crate::engine::invalidate_warm_node();
    for run_id in &run_ids {
        crate::engine::stop_lingering_for_run(run_id);
    }
    crate::cleanup::detached::wake_worker();
    Ok(())
}

pub(super) fn delete_run(run_id: String, service: &Arc<Service>) -> ApiResult<()> {
    if service.driving.load(Ordering::SeqCst) || service.planning.load(Ordering::SeqCst) {
        return Err(ApiError::conflict("Wait for the current operation to finish"));
    }
    let receipts = receipt_owner(service)?;
    let mut runtime = service.runtime.lock()?;
    if service.driving.load(Ordering::SeqCst) || service.planning.load(Ordering::SeqCst) {
        return Err(ApiError::conflict("Wait for the current operation to finish"));
    }
    let root = runtime.root.clone();
    let ids = std::slice::from_ref(&run_id);
    if runtime.state.run_id == run_id && cold_interrupted_owner(&runtime)? {
        // The lookup did not start a worker. Transfer ownership to the
        // cleanup queue directly without first committing a failure.
        let manifest = crate::cleanup::manifest(&root, &runtime.store, &runtime.state, true)
            .map_err(ApiError::internal)?;
        receipts.forget_runs(Some(ids), || {
            runtime.store.delete_runs_with_cleanup_deferred(&[(run_id.clone(), manifest)])
        })?;
        runtime.forget_deleted_runs(ids)?;
    } else {
        receipts.forget_runs(Some(ids), || runtime.delete_runs_deferred(ids))?;
    }
    drop(runtime);
    invalidate_service_cache(&root, Some(&run_id));
    // Retire parked services only after deletion commits and Run locks are
    // released, before waking the cleanup worker, so process teardown cannot
    // block concurrent service lookups or fail a rejected request.
    #[cfg(not(feature = "fixture"))]
    crate::engine::invalidate_warm_node();
    crate::engine::stop_lingering_for_run(&run_id);
    crate::cleanup::detached::wake_worker();
    Ok(())
}

/// A read-only lookup may have installed an owner for an interrupted Run.
/// Any actual scheduling transition retires this exemption.
fn cold_interrupted_owner(runtime: &Runtime) -> ApiResult<bool> {
    if !runtime.replayed_interruption() || !interrupted_history(&runtime.state) {
        return Ok(false);
    }
    let (seen, _) = run_queries::revision(&runtime.store, &runtime.state.run_id)?;
    if runtime.state.event_cursor() != seen {
        return Err(ApiError::conflict("Run changed before deletion"));
    }
    Ok(true)
}

/// Only for a reserved identity with no live worker. Recognize an abandoned
/// attempt without acquiring its former scheduler or signalling its PID.
fn interrupted_history(state: &Snapshot) -> bool {
    let facts = state.activity_facts();
    let review = state.mode.compile_view().review_graph.is_some() && state.mode.compile_view().planning.is_some();
    // Initial planning is reconciled separately from its request files. Do
    // not guess about an unexplained busy phase or a missing writer record.
    if ((state.phase == RunPhase::Planning || facts.planner_running) && !review)
        || (state.phase == RunPhase::LaunchingResult && !facts.result_running)
        || (facts.node_running && !facts.execution_running)
    {
        return false;
    }
    facts.execution_running || facts.merger_running || facts.result_running || facts.publishing || review
}

/// Remove a binding's conversations, never the source project or shared engine
/// cache. Resolve ownership from the database, not the browser's run index.
pub(super) fn delete_workspace(repository: String, service: &Arc<Service>) -> ApiResult<Vec<String>> {
    if repository.trim().is_empty() || !std::path::Path::new(&repository).is_absolute() {
        return Err("An absolute workspace repository is required".into());
    }
    let receipts = receipt_owner(service)?;
    let gate = construction_gate(service)?;
    let construction = gate.try_read().map_err(|_| ApiError::lookup_busy())?;
    let app = app_context(service)?;
    let project = app.binding_gate(&repository).map_err(ApiError::internal)?;
    let removal = project.try_write().map_err(|_| ApiError::conflict(
        "Workspace bindings are changing; retry removal"
    ))?;
    let root = service_data_root(service).map_err(ApiError::internal)?;
    let reader = app.readers.checkout().map_err(ApiError::internal)?;
    let mut ids = reader.runs_for_repository(&repository).map_err(ApiError::internal)?;
    ids.sort();
    if ids.is_empty() { return Ok(ids); }

    // Exclude both cold construction and rebinding to a target until the
    // tombstones commit. A competing lookup must not make us wait in a batch.
    let reservations = reserve_runs(service, &ids)?;
    let guards = reservations.iter().map(|lock| lock.try_lock().map_err(|_| {
        ApiError::conflict("Workspace is busy; wait for its operations to finish")
    })).collect::<Result<Vec<_>, _>>()?;
    let mut services = Vec::new();
    let mut cleanups = Vec::with_capacity(ids.len());
    let active = || ApiError::conflict("Cannot remove a workspace while one of its conversations is active");
    let mut prepare = |id: &str, state: &Snapshot| -> ApiResult<()> {
        if state.run_id != id || !state.repository().is_some_and(|owner| {
            same_repository_binding(owner, &repository)
        }) {
            return Err(ApiError::conflict("Workspace ownership changed; refresh before removing it"));
        }
        let manifest = crate::cleanup::manifest(&root, &reader, state, true).map_err(ApiError::internal)?;
        cleanups.push((id.to_owned(), manifest));
        Ok(())
    };
    for id in &ids {
        if let Some(target) = indexed(&root, id).map_err(ApiError::internal)? {
            services.push((id, target));
        } else {
            let state = run_queries::load(&reader, id)?;
            if Runtime::is_run_active(&state) && !interrupted_history(&state) {
                return Err(active());
            }
            prepare(id, &state)?;
        }
    }
    let writer = app.writer().map_err(ApiError::internal)?;
    let mut runtimes = Vec::with_capacity(services.len());
    for (id, target) in &services {
        let runtime = target.runtime.try_lock().map_err(|error| match error {
            std::sync::TryLockError::WouldBlock => ApiError::conflict("Workspace is busy; wait for its operations to finish"),
            std::sync::TryLockError::Poisoned(error) => error.into(),
        })?;
        if target.driving.load(Ordering::SeqCst)
            || target.planning.load(Ordering::SeqCst)
            || (Runtime::is_run_active(&runtime.state) && !cold_interrupted_owner(&runtime)?)
        {
            return Err(active());
        }
        prepare(id, &runtime.state)?;
        runtimes.push(runtime);
    }
    receipts.forget_runs(Some(&ids), || writer.delete_runs_with_cleanup_deferred(&cleanups))
        .map_err(ApiError::internal)?;
    for runtime in &mut runtimes {
        let id = runtime.state.run_id.clone();
        runtime.forget_deleted_runs(&[id])?;
    }
    drop((runtimes, guards, removal, construction));
    for id in &ids {
        invalidate_service_cache(&root, Some(id));
    }
    #[cfg(not(feature = "fixture"))]
    crate::engine::invalidate_warm_node();
    for id in &ids {
        crate::engine::stop_lingering_for_run(id);
    }
    crate::cleanup::detached::wake_worker();
    Ok(ids)
}

pub(super) fn service_is_active_graph_or_planning(service: &Service) -> bool {
    if service.planning.load(Ordering::SeqCst) {
        return true;
    }
    let driving = service.driving.load(Ordering::SeqCst);
    match service.runtime.try_lock() {
        Ok(runtime) => !runtime.state.is_direct() && (driving || runtime.active()),
        // Conservative when lock is contended (e.g. approve()/add_manual_node()
        // transitioning a Run to active before driving=true): defer shadow GC.
        Err(_) => true,
    }
}

fn any_active_graph_or_planning_service(primary: &Arc<Service>) -> bool {
    if service_is_active_graph_or_planning(primary) {
        return true;
    }
    // Conservatively defer GC on registry contention.
    try_all_live_services().is_none_or(|services| services.into_iter()
        .any(|(_, service)| service_is_active_graph_or_planning(&service)))
}

#[cfg(test)]
pub(super) fn retry_cleanup_tasks(service: &Arc<Service>) -> Result<(), String> {
    retry_cleanup_tasks_with_gc(service, true)
}

pub(super) fn retry_cleanup_tasks_with_gc(
    service: &Arc<Service>,
    run_periodic_orphan_gc: bool,
) -> Result<(), String> {
    let root = service_data_root(service)?;
    // Deleted Run IDs cannot be reused; detached receipts can only remove their
    // unique retired paths. Neither needs to hold a live Run's mutex during I/O.
    let store = app_context(service)?.writer()?;
    let tasks = store.pending_cleanups()?;
    let mut cleaned_deleted = false;
    for task in tasks {
        if task.manifest.sequence.is_none() || store.run_was_deleted(&task.run_id)? {
            cleaned_deleted = true;
            if let Err(error) = crate::cleanup::attempt(&root, &store, &task) {
                eprintln!("[Pi^n] Pending cleanup {}: {error}", task.run_id);
            }
            continue;
        }
        let target = match service_for_run(service, &task.run_id, false) {
            Ok(target) => target,
            // Never substitute a different Run's mutex for ownership. A busy
            // or temporarily unavailable service retains its task for retry.
            Err(_) => continue,
        };
        if task.manifest.sequence.is_some()
            && (target.driving.load(Ordering::SeqCst) || target.planning.load(Ordering::SeqCst))
        {
            continue;
        }
        let runtime = target.runtime.lock().map_err(|error| error.to_string())?;
        // Deletion can commit between selecting the workspace task and locking
        // its Run. Release the lock and execute the replacement deletion task.
        if runtime.store.run_was_deleted(&task.run_id)? {
            drop(runtime);
            cleaned_deleted = true;
            if let Err(error) = crate::cleanup::attempt(&root, &store, &task) {
                eprintln!("[Pi^n] Pending cleanup {}: {error}", task.run_id);
            }
            continue;
        }
        if task.manifest.sequence.is_some()
            && (target.driving.load(Ordering::SeqCst) || target.planning.load(Ordering::SeqCst))
        {
            continue;
        }
        if let Err(error) = runtime.retry_cleanup_deferred(&task.run_id) {
            eprintln!("[Pi^n] Pending cleanup {}: {error}", task.run_id);
        }
    }
    if cleaned_deleted {
        store.reclaim_deleted_pages_passive();
    }
    if run_periodic_orphan_gc {
        if let Err(error) = crate::attachment_inputs::prune_orphaned_unscoped(
            &root,
            &store,
            std::time::Duration::from_secs(24 * 60 * 60),
        ) {
            eprintln!("[Pi^n] Orphaned attachment cleanup: {error}");
        }
        if let Err(error) = crate::cleanup::prune_orphaned_shadow_repos_with_guard(
            &root,
            &store,
            std::time::Duration::from_secs(10 * 60),
            || any_active_graph_or_planning_service(service),
        ) {
            eprintln!("[Pi^n] Orphaned shadow repository cleanup: {error}");
        }
        if let Err(error) = crate::cleanup::prune_retained_shadow_views_with_guard(
            &root,
            &store,
            || any_active_graph_or_planning_service(service),
        ) {
            eprintln!("[Pi^n] Retained shadow view cleanup: {error}");
        }
        if let Err(error) = crate::cleanup::prune_orphaned_publication_dirs(
            &root,
            &store,
            std::time::Duration::from_secs(60 * 60),
        ) {
            eprintln!("[Pi^n] Orphaned publication cache cleanup: {error}");
        }
    }
    crate::cleanup::detached::drain(&root, &store)
}

pub(super) fn enqueue_recovered_cleanup_tasks(service: &Arc<Service>) -> Result<(), String> {
    let runtime = service.runtime.lock().map_err(|error| error.to_string())?;
    for id in runtime.store.orphaned_cleanup_owners()? {
        let manifest = crate::cleanup::Manifest {
            targets: runtime.store.owned_cleanup_targets(&id)?,
            ..Default::default()
        };
        runtime
            .store
            .delete_run_with_cleanup(&id, Some(&manifest))?;
    }
    // Catch successful publications interrupted before cleanup was queued.
    // Queue the exact publication generation we found. The worker replays and
    // revalidates the Run before deletion; startup doesn't need its history.
    for (id, sequence) in runtime.store.completed_workspace_publications()? {
        if runtime.store.cleanup_task(&id)?.is_none() {
            runtime.store.enqueue_cleanup(
                &id,
                &crate::cleanup::Manifest {
                    targets: runtime.store.owned_cleanup_targets(&id)?,
                    sequence: Some(sequence),
                    ..Default::default()
                },
            )?;
        }
    }
    Ok(())
}

#[cfg(test)]
pub(super) fn recover_cleanup_tasks(service: &Arc<Service>) -> Result<(), String> {
    enqueue_recovered_cleanup_tasks(service)?;
    retry_cleanup_tasks_with_gc(service, true)
}

#[test]
fn deletion_only_ignores_writers_from_unclaimed_cold_replay() {
    use crate::server::service_responsiveness_tests::primary;
    for workspace in [false, true] {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("data");
        let project = temp.path().join("source");
        fs::create_dir_all(&project).unwrap();
        let repository = project.to_string_lossy().into_owned();
        let (run, seen) = {
            let service = primary(&root);
            let mut runtime = service.runtime.lock().unwrap();
            let config = serde_json::from_value(serde_json::json!({
                "repository":repository, "model":"test/model"
            })).unwrap();
            runtime.open_direct_fixture("work".into(), config, None).unwrap();
            runtime.jobs().unwrap().remove(0);
            let id = runtime.state.run_id.clone();
            let seen = runtime.state.event_cursor();
            drop(runtime);
            // Even if the driver flag were not yet set, this live writer
            // cannot be treated as a crashed process by the deletion path.
            if workspace {
                assert!(delete_workspace(repository.clone(), &service).is_err());
            } else {
                assert!(delete_run(id.clone(), &service).is_err());
            }
            (id, seen)
        };
        let service = primary(&root);
        let owner = service_for_run(&service, &run, false).unwrap();
        let delete = || {
            if workspace {
                delete_workspace(repository.clone(), &service).map(|_| ())
            } else {
                delete_run(run.clone(), &owner)
            }
        };
        let db = rusqlite::Connection::open(root.join("events.sqlite")).unwrap();
        db.execute_batch("CREATE TRIGGER abort_retirement BEFORE DELETE ON events
            BEGIN SELECT RAISE(ABORT, 'interrupted retirement'); END;").unwrap();
        assert!(delete().unwrap_err().message.contains("interrupted retirement"));
        let old = owner.runtime.lock().unwrap().store.load(&run).unwrap();
        assert_eq!(old.event_cursor(), seen);
        assert_eq!(old.executions[0].status, "running");
        db.execute_batch("DROP TRIGGER abort_retirement").unwrap();
        delete().unwrap();
        assert!(service.runtime.lock().unwrap().store.run_was_deleted(&run).unwrap());
    }
}
