//! Turn-private tool exchange beside the candidate graph, including the
//! headless ACP/A2A host which intentionally has no HTTP listener. The event
//! log is authoritative; these files are never read back on reload.
use super::*;
use serde::{Deserialize, Serialize};

const MAX_REPORT_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Request<'a> {
    planning_id: &'a str,
    #[serde(flatten)]
    review: &'a Acceptance,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Receipt {
    planning_id: String,
    execution_id: String,
    graph: Graph,
    observations: Vec<Observation>,
}

pub(super) struct Exchange {
    request: PathBuf,
    receipt: PathBuf,
}

impl Exchange {
    pub(super) fn open(graph: &Path, summary: &PlanningSummary) -> ApiResult<Option<Self>> {
        let Some(review) = &summary.acceptance else {
            return Ok(None);
        };
        let suffix = |name: &str| {
            let mut path = graph.as_os_str().to_owned();
            path.push(name);
            PathBuf::from(path)
        };
        let request = suffix(".requirements");
        let receipt = suffix(".verdicts");
        let mut file = fs::File::create_new(&request).map_err(ApiError::internal)?;
        let exchange = Self { request, receipt };
        serde_json::to_writer(
            &mut file,
            &Request {
                planning_id: &summary.planning_id,
                review,
            },
        )
        .map_err(ApiError::internal)?;
        Ok(Some(exchange))
    }

    pub(super) fn collect(self, graph: &Graph, summary: &mut PlanningSummary) -> ApiResult<()> {
        let path = &self.receipt;
        let missing = || {
            ApiError::invalid(
                "Planner did not submit a goal review. Continue the review and call review_goals.",
            )
        };
        let meta = fs::symlink_metadata(path).map_err(|_| missing())?;
        if !meta.is_file() || meta.len() > MAX_REPORT_BYTES {
            return Err(missing());
        }
        let mut options = fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let file = options.open(path).map_err(ApiError::internal)?;
        let receipt: Receipt = serde_json::from_reader(file.take(MAX_REPORT_BYTES + 1))
            .map_err(|error| ApiError::invalid(format!("Invalid Planner review: {error}")))?;
        let review = summary
            .acceptance
            .as_mut()
            .ok_or("Missing review requirements")?;
        if receipt.planning_id != summary.planning_id
            || receipt.execution_id != review.execution_id
            || &receipt.graph != graph
        {
            return Err(ApiError::conflict(
                "Planner review does not match the final delivery and graph.",
            ));
        }
        review.record(receipt.observations)?;
        Ok(())
    }
}

impl Drop for Exchange {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.request);
        let _ = fs::remove_file(&self.receipt);
    }
}
