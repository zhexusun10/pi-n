//! A saved edit owns its marker, not the user records left before it.
//! A successful continuation must see the edit on the active path. Otherwise
//! resend only when the complete suffix proves no message was delivered.
use super::*;
use crate::model::NodeSessionCut;
use std::io::{Seek, SeekFrom};

pub(crate) struct PlannerEditDelivery {
    seal: Option<[u8; 20]>,
    pub(crate) delivered: bool,
}

impl PlannerEditDelivery {
    pub(crate) fn inspect(
        directory: &Path,
        run: &str,
        workspace: &Path,
        cut: Option<&NodeSessionCut>,
        turn_id: &str,
        instruction: &str,
        images: &[crate::model::ImageAttachment],
    ) -> Result<Self, String> {
        if files::find_session_path(directory, run)?.is_none() && cut.is_none() {
            return Ok(Self {
                seal: None,
                delivered: false,
            });
        }
        let (file, reader, _) = SessionFile::open(directory, run, workspace, false)?;
        let start = cut.map_or(file.header_len, |cut| cut.writer_bytes);
        if cut.is_none() {
            // An opening edited before Pi ever ran has no sealed marker.
            // A transferred session can never be such an opening.
            if file.parent.is_some() || file.inherited_count.is_some() {
                return Err(CHANGED.into());
            }
            if reader
                .get_ref()
                .metadata()
                .map_err(|e| e.to_string())?
                .len()
                == start
            {
                return Ok(Self {
                    seal: Some(file.seal(Sha1::new())?),
                    delivered: false,
                });
            }
        }
        let tree = EditTree::read_open(file, reader, cut.map_or(ReadFor::Fork, ReadFor::Retry))?;
        // ReadFor::Retry verifies the original file, header and every byte
        // through the marker. A missing boundary means truncation or rewrite.
        let first = if cut.is_some() {
            tree.prefix.as_ref().ok_or(CHANGED)?.count - 1
        } else {
            0
        };
        if tree.index.topology.entries[first..]
            .iter()
            .any(|row| !row.active)
        {
            return Err(CHANGED.into());
        }
        let seal = tree.pin.file.seal(tree.body)?;
        let mut reader = BufReader::new(tree.handle);
        reader
            .seek(SeekFrom::Start(start))
            .map_err(|e| e.to_string())?;
        let mut line = String::new();
        loop {
            line.clear();
            if reader.read_line(&mut line).map_err(|e| e.to_string())? == 0 {
                return Ok(Self {
                    seal: Some(seal),
                    delivered: false,
                });
            }
            let row: Value = serde_json::from_str(&line).map_err(|_| CHANGED)?;
            if startup_metadata(&row) {
                continue;
            }
            let message = &row["message"];
            let user = planner_user(message).ok_or(CHANGED)?;
            // Pi stores the RPC payload in order. A matching count or a
            // display filename cannot identify an image-only replacement.
            let attached = message["content"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|block| block["type"] == "image")
                .map(|block| (block["mimeType"].as_str(), block["data"].as_str()));
            let expected = images
                .iter()
                .map(|image| (Some(image.mime_type.as_str()), Some(image.data.as_str())));
            if row["type"] != "message"
                || message[crate::session_metadata::TURN_ID] != turn_id
                || user.request_id.is_some()
                || !matches_user_text(&user.text, instruction, true)
                || !attached.eq(expected)
            {
                return Err(CHANGED.into());
            }
            return Ok(Self {
                seal: Some(seal),
                delivered: true,
            });
        }
    }

    /// Admission and launch straddle the publication of a new attempt.
    pub(crate) fn recheck(
        &self,
        directory: &Path,
        run: &str,
        workspace: &Path,
    ) -> Result<(), String> {
        let seal = files::find_session_path(directory, run)?
            .map(|_| writer_seal(directory, run, workspace))
            .transpose()?;
        if seal != self.seal {
            return Err(CHANGED.into());
        }
        Ok(())
    }
}
