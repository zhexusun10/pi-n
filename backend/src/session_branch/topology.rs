//! Parent links, active ancestry and turn boundaries for a single session.
//! The preceding input follows parentId, never file adjacency: siblings and
//! abandoned branches cannot turn an opening into a follow-up.
use super::entry::{Input, Row};
use std::{borrow::Cow, collections::HashMap};

/// Conversation exports can borrow IDs from their input. Streaming edits
/// share each decoded ID between the forward lookup and file-order links.
#[derive(Default)]
pub(super) struct Topology<Id> {
    positions: HashMap<Id, usize>,
    pub entries: Vec<Link<Id>>,
}

pub(super) struct Link<Id> {
    pub id: Id,
    pub parent: Option<usize>,
    pub active: bool,
    pub input: Input,
    pub previous_input: Option<usize>,
}

impl<Id> Link<Id> {
    pub fn opens_conversation(&self) -> bool {
        self.input.starts_turn() && self.previous_input.is_none()
    }
}

impl<Id: std::borrow::Borrow<str> + Clone + Eq + std::hash::Hash> Topology<Id> {
    pub fn push<'a>(&mut self, row: &Row<'a>) -> Result<&Link<Id>, String>
    where
        Id: From<Cow<'a, str>>,
    {
        let id = Id::from(row.id.clone());
        // Resolve before inserting: no self-links, missing or future parents.
        let parent = row.parent.as_ref().ok_or("Invalid Pi session parent")?.as_deref()
            .map(|id| self.positions.get(id).copied().ok_or("Pi session contains a missing parent"))
            .transpose()?;
        let previous_input = parent.and_then(|index| {
            let prior = &self.entries[index];
            if prior.input.starts_turn() { Some(index) } else { prior.previous_input }
        });
        if self.positions.insert(id.clone(), self.entries.len()).is_some() {
            return Err("Pi session contains duplicate entry identities".into());
        }
        self.entries.push(Link { id, parent, active: false, input: row.input, previous_input });
        Ok(self.entries.last().unwrap())
    }

    pub fn is_active(&self, id: &str) -> bool {
        self.positions.get(id).is_some_and(|&i| self.entries[i].active)
    }

    pub fn inputs_before(&self, position: usize) -> impl Iterator<Item = usize> + '_ {
        std::iter::successors(self.entries[position].previous_input, |&i| self.entries[i].previous_input)
    }

    pub fn mark_active(&mut self) {
        // Appended progress may have switched branches since selection.
        for entry in &mut self.entries {
            entry.active = false;
        }
        let mut cursor = self.entries.len().checked_sub(1);
        while let Some(index) = cursor {
            self.entries[index].active = true;
            cursor = self.entries[index].parent;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_branch::entry::Projection;

    #[test]
    fn all_readers_agree_on_the_opening_and_previous_input_on_each_path() {
        // The abandoned trigger must not own the other path. Neither a
        // receipt in plugin details nor a private review starts a turn.
        let rows = [
            (r#"{"type":"custom_message","id":"meta","parentId":null,"customType":"setup","details":{"piNCustomTurnId":"fake"}}"#, Input::None),
            (r#"{"type":"custom_message","id":"call","parentId":"meta","piNCustomTurnId":"one","content":[],"display":false,"customType":"ext"}"#, Input::Native),
            (r#"{"type":"message","id":"reply","parentId":"call","message":{"role":"assistant"}}"#, Input::None),
            (r#"{"type":"message","id":"steer","parentId":"reply","message":{"content":"typed","role":"user"}}"#, Input::User),
            (r#"{"type":"message","id":"review","parentId":"meta","message":{"role":"user","piNPlannerContext":{"kind":"review"},"content":"private"}}"#, Input::Review),
            (r#"{"type":"message","id":"user","parentId":"review","message":{"piNTurnId":"two","role":"user","content":[{"type":"image","data":"test"}]}}"#, Input::User),
            (r#"{"type":"message","id":"feedback","parentId":"user","message":{"role":"user","piNFeedbackId":"three","content":"next"}}"#, Input::Feedback),
        ];
        for mode in [Projection::Metadata, Projection::Selection, Projection::Fork] {
            let mut tree = Topology::<Cow<'_, str>>::default();
            for (raw, input) in rows {
                let row = Row::parse(raw, mode).unwrap();
                assert_eq!(row.input, input);
                assert!(row.issue.is_none());
                tree.push(&row).unwrap();
            }
            tree.mark_active();
            let openings: Vec<_> = tree.entries.iter().filter(|e| e.opens_conversation())
                .map(|e| (e.id.as_ref(), e.active)).collect();
            assert_eq!(openings, [("call", false), ("user", true)]);
            assert_eq!(tree.inputs_before(3).collect::<Vec<_>>(), [1]);
            assert_eq!(tree.inputs_before(6).collect::<Vec<_>>(), [5]);
        }
    }
}
