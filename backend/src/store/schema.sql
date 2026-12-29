CREATE TABLE execution_logs (
    run_id TEXT NOT NULL, execution_id TEXT NOT NULL, offset INTEGER NOT NULL,
    bytes INTEGER NOT NULL, text TEXT NOT NULL, PRIMARY KEY(execution_id, offset)
) WITHOUT ROWID;
CREATE INDEX idx_exec_logs_run ON execution_logs(run_id);
CREATE TABLE cache_warm_usage (
    run_id TEXT NOT NULL, session_id TEXT NOT NULL, entry_id TEXT NOT NULL,
    usage TEXT NOT NULL, PRIMARY KEY(run_id, session_id, entry_id)
) WITHOUT ROWID;
CREATE TABLE events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, timestamp INTEGER NOT NULL, payload TEXT NOT NULL, planning_id TEXT, nested_planning_id TEXT, kind TEXT NOT NULL, execution_id TEXT);
CREATE INDEX events_run ON events(run_id, sequence);
CREATE UNIQUE INDEX events_turn_identity ON events(run_id, json_extract(payload, '$.turn_id'))
    WHERE kind='node_input_bound';
CREATE UNIQUE INDEX events_turn_dispatch ON events(run_id, execution_id)
    WHERE kind IN ('node_input_bound','node_input_retried');
CREATE INDEX events_hook_inputs ON events(run_id)
  WHERE kind IN ('created','planning_started','direct_opened','steered','merger_continued','node_messaged','invalidated','conversation_edited')
    AND instr(payload,'ambient-hooks')>0 AND instr(payload,'hook.json')>0;
CREATE TABLE event_outbox (
    run_id TEXT NOT NULL, topic TEXT NOT NULL, sequence INTEGER NOT NULL,
    payload TEXT NOT NULL, seal TEXT, PRIMARY KEY(run_id,topic,sequence)
) WITHOUT ROWID;
CREATE INDEX outbox_topic ON event_outbox(topic,sequence);
CREATE TABLE outbox_faults (
    run_id TEXT NOT NULL, topic TEXT NOT NULL, sequence INTEGER NOT NULL,
    attempts INTEGER NOT NULL, next_retry_at INTEGER, last_error TEXT NOT NULL,
    PRIMARY KEY(run_id,topic,sequence)
) WITHOUT ROWID;
CREATE TABLE outbox_pending_seals (
    run_id TEXT NOT NULL, topic TEXT NOT NULL, sequence INTEGER NOT NULL,
    seal TEXT NOT NULL, PRIMARY KEY(run_id,topic,sequence)
) WITHOUT ROWID;
CREATE TRIGGER forget_pending_seal AFTER DELETE ON event_outbox
BEGIN
    DELETE FROM outbox_pending_seals WHERE run_id=OLD.run_id AND topic=OLD.topic AND sequence=OLD.sequence;
END;
CREATE TRIGGER forget_outbox_fault AFTER DELETE ON event_outbox
BEGIN
    DELETE FROM outbox_faults WHERE run_id=OLD.run_id AND topic=OLD.topic AND sequence=OLD.sequence;
END;
CREATE TABLE event_images (
    run_id TEXT NOT NULL, digest TEXT NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY(run_id, digest)
);
CREATE TABLE checkpoints (run_id TEXT PRIMARY KEY, sequence INTEGER NOT NULL, payload TEXT NOT NULL);
CREATE TABLE transcript_format (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, schema_id TEXT NOT NULL);
CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL);
CREATE TABLE run_metadata (run_id TEXT PRIMARY KEY, last_sequence INTEGER NOT NULL, repository TEXT NOT NULL, plan_type TEXT, phase TEXT NOT NULL, undelivered_result INTEGER NOT NULL);
CREATE TABLE workspace_selection (id INTEGER PRIMARY KEY CHECK(id=1), run_id TEXT);
CREATE TABLE deleted_runs (run_id TEXT PRIMARY KEY);
CREATE TABLE run_owned_directories (run_id TEXT NOT NULL, target TEXT NOT NULL, PRIMARY KEY(run_id,target));
CREATE INDEX run_owned_target ON run_owned_directories(target,run_id);
CREATE TABLE cleanup_tasks (run_id TEXT PRIMARY KEY, payload TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT);
CREATE TABLE workspace_cleanup_done (run_id TEXT PRIMARY KEY, sequence INTEGER NOT NULL);
CREATE TABLE detached_workspaces (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
CREATE TABLE cleanup_sources (path TEXT PRIMARY KEY);
INSERT INTO workspace_selection(id,run_id) VALUES(1,NULL);
CREATE INDEX events_planning_id ON events(planning_id) WHERE planning_id IS NOT NULL;
CREATE INDEX events_nested_planning_id ON events(nested_planning_id) WHERE nested_planning_id IS NOT NULL;
CREATE INDEX events_execution ON events(execution_id,kind);
CREATE INDEX events_branch_parent ON events(json_extract(payload,'$.lineage[#-1].parent'))
  WHERE kind='conversation_branched';
