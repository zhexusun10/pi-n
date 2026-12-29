//! A task ID is literal, including names that look like agent labels.
//! The execution ID selects an attempt. Its actor selects the domain owner.
use super::Execution;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[serde(
    tag = "kind",
    content = "value",
    rename_all = "camelCase",
    deny_unknown_fields
)]
pub enum Actor {
    Planner,
    Task(String),
    Merger(MergerTarget),
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
#[serde(
    tag = "kind",
    content = "value",
    rename_all = "camelCase",
    deny_unknown_fields
)]
pub enum MergerTarget {
    Publication,
    Node(String),
}

impl MergerTarget {
    /// The spelling on the workbench is only a label. Routing, ownership
    /// and continuation always use the structured target on the execution.
    pub(crate) fn display_name(&self) -> String {
        match self {
            Self::Publication => "merger".into(),
            Self::Node(id) => format!("merge:{id}"),
        }
    }
}

impl Actor {
    pub(crate) fn valid(&self) -> bool {
        match self {
            Self::Task(id) | Self::Merger(MergerTarget::Node(id)) => !id.is_empty(),
            Self::Planner | Self::Merger(MergerTarget::Publication) => true,
        }
    }
}

impl Execution {
    pub fn actor(&self) -> Actor {
        match &self.merger_target {
            Some(target) => Actor::Merger(target.clone()),
            None => Actor::Task(self.node.clone()),
        }
    }

    pub fn merger_node(&self) -> Option<&str> {
        match self.merger_target.as_ref()? {
            MergerTarget::Node(node) => Some(node),
            MergerTarget::Publication => None,
        }
    }

    pub fn is_publication_merger(&self) -> bool {
        matches!(self.merger_target, Some(MergerTarget::Publication))
    }

    pub(crate) fn validate_actor(&self, merger: bool) -> Result<(), String> {
        if merger != self.merger_target.is_some() || !self.actor().valid() {
            return Err("Invalid execution actor for this journal collection".into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::EventKind;
    use serde_json::json;
    use std::collections::BTreeSet;

    fn writer(id: &str, label: &str, target: Option<MergerTarget>) -> Execution {
        serde_json::from_value(json!({
            "id": id, "sessionId": id, "node": label, "mergerTarget": target,
            "attempt": 1, "revision": 1, "worktree": "project", "before": "",
            "status": "running", "startedAt": 1,
        }))
        .unwrap()
    }

    #[test]
    fn literal_task_ids_and_merger_labels_never_define_an_actor() {
        for label in ["planner", "merger", "merge:join", "merge:merge:join"] {
            let task = writer("task", label, None);
            let publication = writer("publication", label, Some(MergerTarget::Publication));
            let repair = writer(
                "repair",
                label,
                Some(MergerTarget::Node("merge:join".into())),
            );
            let owners = BTreeSet::from([
                Actor::Planner,
                task.actor(),
                publication.actor(),
                repair.actor(),
            ]);
            assert_eq!(owners.len(), 4);
            assert_eq!(task.actor(), Actor::Task(label.into()));
            assert_eq!(repair.merger_node(), Some("merge:join"));
            assert!(publication.is_publication_merger());
            assert!(!repair.is_publication_merger());
            assert!(task.merger_node().is_none() && !task.is_publication_merger());
        }
    }

    #[test]
    fn a_writer_is_current_for_its_own_target_even_when_every_label_collides() {
        use crate::model::{NodePhase, NodeState, RunState, Snapshot};
        let mut state = Snapshot {
            lifecycle: RunState::fixture("running", true),
            ..Default::default()
        };
        for name in ["merger", "merge:join", "planner"] {
            state.nodes.insert(
                name.into(),
                NodeState {
                    revision: 1,
                    status: NodePhase::Running,
                    ..Default::default()
                },
            );
        }
        state.executions.push(writer("task", "merger", None));
        state.mode.compile_mut().mergers.extend([
            writer(
                "join",
                "merger",
                Some(MergerTarget::Node("merge:join".into())),
            ),
            writer(
                "planner",
                "merger",
                Some(MergerTarget::Node("planner".into())),
            ),
            writer("publication", "merger", Some(MergerTarget::Publication)),
        ]);
        assert_eq!(state.current_delivery_writer("merger", "task"), Some(false));
        for id in ["join", "planner", "publication"] {
            assert_eq!(state.current_delivery_writer("merger", id), Some(true));
        }
        state.nodes.get_mut("planner").unwrap().revision += 1;
        assert_eq!(state.current_delivery_writer("merger", "planner"), None);
        assert_eq!(state.current_delivery_writer("merger", "join"), Some(true));
        assert_eq!(
            state.current_delivery_writer("merger", "publication"),
            Some(true)
        );
        assert_eq!(state.current_delivery_writer("merger", "task"), Some(false));
    }

    #[test]
    fn journal_rejects_missing_empty_or_misplaced_merger_targets() {
        for target in [None, Some(MergerTarget::Node(String::new()))] {
            let execution = writer("repair", "merge:join", target);
            assert!(EventKind::MergerStarted { execution }
                .validate_current_format()
                .is_err());
        }
        let execution = writer("task", "merger", Some(MergerTarget::Publication));
        assert!(EventKind::Started {
            execution,
            message_sequences: None,
            fresh_restart: false,
        }
        .validate_current_format()
        .is_err());
    }
}
