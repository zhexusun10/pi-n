use super::*;

#[derive(Default)]
pub(super) struct Probe {
    start: i64,
    installed: bool,
}

impl Probe {
    pub(super) fn step(&mut self, op: Op, rt: &mut Runtime, source: &Path) {
        let run = rt.state.run_id.clone();
        match op {
            Publication => {
                assert!(rt.jobs().unwrap().is_empty());
                self.start = PublicationAttempt::capture(rt, &run).unwrap().start;
            }
            LatePublicationFailure => {
                let cursor = rt.state.event_cursor();
                rt.fail_publication_attempt(&run, self.start, "worker lost".into())
                    .unwrap();
                if self.installed {
                    assert_eq!(rt.state.event_cursor(), cursor);
                }
            }
            RetryPublication if self.installed => assert!(rt.retry_publication().is_err()),
            RetryPublication => {
                rt.retry_publication().unwrap();
                let retry = PublicationAttempt::capture(rt, &run).unwrap();
                assert_ne!(retry.start, self.start);
                self.start = retry.start;
            }
            LoseAck => {
                let attempt = PublicationAttempt::capture(rt, &run).unwrap();
                let delivery = attempt.open().unwrap();
                let branch = rt.source_binding().unwrap().resolve(source).unwrap();
                let head = crate::graph_merge::merge_graph_scoped_at(
                    source,
                    &attempt.publication.heads,
                    &rt.exclusions().unwrap(),
                    delivery.workspace(),
                    branch.as_deref(),
                    |_| panic!("unexpected conflict"),
                )
                .unwrap();
                let descriptor = rt.publication_descriptor(&head).unwrap();
                let db = Connection::open(rt.root.join("events.sqlite")).unwrap();
                db.execute_batch(
                    "CREATE TRIGGER lose_ack AFTER INSERT ON events
                    WHEN NEW.kind='publication_completed'
                    BEGIN SELECT RAISE(ABORT,'lost acknowledgement'); END;",
                )
                .unwrap();
                let result = delivery
                    .commit(rt, head, descriptor, Default::default())
                    .unwrap();
                assert!(
                    matches!(result, PublicationCommit::Pending(e) if e.contains("lost acknowledgement"))
                );
                db.execute_batch("DROP TRIGGER lose_ack").unwrap();
                assert!(rt.jobs().err().unwrap().contains("Restart to verify"));
                let file = source.join("task.txt");
                assert_eq!(fs::read_to_string(&file).unwrap(), "self-contained task");
                fs::write(file, "user edit after installation").unwrap();
                self.installed = true;
            }
            _ => unreachable!(),
        }
    }

    pub(super) fn check(&self, rt: &Runtime, source: &Path) {
        if !self.installed {
            return;
        }
        assert_eq!(
            fs::read_to_string(source.join("task.txt")).unwrap(),
            "user edit after installation"
        );
        assert!(!rt.publication_ready(false));
        assert!(PublicationAttempt::capture(rt, &rt.state.run_id).is_err());
        assert!(!rt
            .state
            .events
            .iter()
            .any(|e| e.sequence > self.start
                && matches!(e.kind, EventKind::PublicationStarted { .. })));
    }
}
