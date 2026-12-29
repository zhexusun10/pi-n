//! Planner edit transaction shared by loopback RPC and the file adapter.
//! Adapters supply one observed candidate and the matching Runtime facts.
//! Only an accepted edit carries a replacement graph.
use super::{
    apply_graph_patch, compile_with_context, Diagnostic, Graph, GraphPatch, PlannerRevisionContext,
};
use serde::Serialize;

super::ir::graph_record! {
    pub(crate) struct EditRequest {
        pub graph: Graph,
        pub patch: GraphPatch,
        pub feedback_enabled: bool,
        pub isolated_workspaces_enabled: bool,
        pub unremovable_nodes: Vec<String>,
        pub revision_context: Option<PlannerRevisionContext>,
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EditReport {
    ok: bool,
    summary: String,
    warnings: Vec<String>,
    notes: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rerun_risk: Option<usize>,
}

#[derive(Serialize)]
pub(crate) struct PreparedEdit {
    #[serde(skip)]
    pub plan: super::Plan,
    pub graph: Graph,
    #[serde(flatten)]
    pub report: EditReport,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum EditStage {
    Parameters,
    Patch,
    Compile,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RejectedEdit {
    ok: bool,
    stage: EditStage,
    diagnostics: Vec<Diagnostic>,
    existing_node_ids: Vec<String>,
}

impl RejectedEdit {
    pub(crate) fn parameter_error(&self) -> Option<&str> {
        (self.stage == EditStage::Parameters).then(|| self.diagnostics[0].message.as_str())
    }
}

impl EditRequest {
    fn check_parameters(&self) -> Result<(), &'static str> {
        if !self.isolated_workspaces_enabled
            && self
                .patch
                .nodes
                .iter()
                .any(|edit| edit.isolated_workspace.is_some())
        {
            return Err("Unexpected node property.");
        }
        if self.patch.nodes.is_empty() && self.patch.edges.is_empty() {
            return Err("edit_graph requires at least one node or edge edit.");
        }
        Ok(())
    }

    pub(crate) fn prepare(self) -> Result<PreparedEdit, RejectedEdit> {
        let reject = |stage, graph: &Graph, mut diagnostics: Vec<Diagnostic>| {
            // Retained routes remain enforced when feedback is hidden. Offer
            // only repairs the current tool schema can actually express.
            if !self.feedback_enabled {
                for diagnostic in &mut diagnostics {
                    match diagnostic.code.as_str() {
                        "E207" => diagnostic.message = "This batch removes a dependency path required by a retained graph constraint. Preserve the required path, including any replacement path in the same batch. If the constraint cannot be preserved, ask the user to repair the graph in the Graph IR editor. The graph is unchanged.".into(),
                        "E208" => diagnostic.message = "The saved graph contains incompatible retained routes. Ask the user to repair the graph in the Graph IR editor before continuing. The graph is unchanged.".into(),
                        _ => {}
                    }
                }
            }
            RejectedEdit {
                ok: false,
                stage,
                diagnostics,
                existing_node_ids: graph.nodes.iter().map(|node| node.id.clone()).collect(),
            }
        };
        self.check_parameters().map_err(|error| {
            reject(
                EditStage::Parameters,
                &self.graph,
                vec![Diagnostic {
                    code: "invalid-patch".into(),
                    message: error.into(),
                    dependency_path: None,
                }],
            )
        })?;
        let mut graph = self.graph.clone();
        let applied = apply_graph_patch(&mut graph, &self.patch, self.feedback_enabled)
            .map_err(|errors| reject(EditStage::Patch, &graph, errors))?;
        let compiled = compile_with_context(
            &graph,
            Some(&self.graph),
            false,
            &self.unremovable_nodes,
            self.revision_context.as_ref(),
        );
        if compiled.plan.is_none() || !compiled.diagnostics.is_empty() {
            return Err(reject(EditStage::Compile, &graph, compiled.diagnostics));
        }

        let warnings = compiled
            .mutation_warnings
            .unwrap_or_default()
            .into_iter()
            .filter(|warning| {
                warning.code != "W303" && (self.feedback_enabled || warning.code != "W302")
            })
            .map(|warning| warning.message)
            .collect();
        Ok(PreparedEdit {
            plan: compiled.plan.expect("validated edit has a plan"),
            graph,
            report: EditReport {
                ok: true,
                summary: applied.summary,
                warnings,
                notes: applied.notes,
                rerun_risk: compiled.revision_impact.map(|impact| impact.rerun_count),
            },
        })
    }
}

/// Offline tool transport. Returning the replacement keeps cancellation,
/// report preparation and atomic replacement under Pi's file queue.
pub fn edit_graph_json(input: &str) -> serde_json::Result<String> {
    let request: EditRequest = serde_json::from_str(input)?;
    match request.prepare() {
        Ok(edit) => serde_json::to_string(&edit),
        Err(rejection) => serde_json::to_string(&rejection),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn request(patch: Value) -> Value {
        json!({
            "graph": {
                "nodes": [{"id":"build","task":"Build"}, {"id":"test","task":"Verify"}],
                "edges": [{"from":"build","to":"test","feedback":false}],
            },
            "patch": patch,
            "unremovableNodes": [],
            "feedbackEnabled": false,
            "isolatedWorkspacesEnabled": false,
        })
    }

    fn edit(request: &Value) -> Value {
        let result = edit_graph_json(&request.to_string()).unwrap();
        serde_json::from_str(&result).unwrap()
    }

    #[test]
    fn offline_edit_requires_explicit_protection_and_rejects_unknown_choices() {
        for key in [
            "unremovableNodes",
            "feedbackEnabled",
            "isolatedWorkspacesEnabled",
        ] {
            let mut input = request(json!({"nodes":[{"id":"build","delete":true}]}));
            input.as_object_mut().unwrap().remove(key);
            assert!(edit_graph_json(&input.to_string()).is_err(), "{key}");
            input[key] = Value::Null;
            assert!(edit_graph_json(&input.to_string()).is_err(), "{key}");
        }
        for patch in [
            json!({"nodes":[{"id":"build","task":null}]}),
            json!({"nodes":[{"id":"build","unknown":true}]}),
            json!({"edges":[["build","test",false]]}),
        ] {
            assert!(edit_graph_json(&request(patch).to_string()).is_err());
        }
    }

    #[test]
    fn offline_refusals_keep_the_entire_candidate_private() {
        for (patch, stage, code) in [
            (
                json!({"nodes":[{"id":"build","isolatedWorkspace":true}]}),
                "parameters",
                "invalid-patch",
            ),
            (
                json!({"nodes":[{"id":"build"},{"id":"build","delete":true}]}),
                "patch",
                "duplicate-target",
            ),
            (
                json!({"edges":[{"from":"test","to":"build","feedback":true}]}),
                "patch",
                "feedback-disabled",
            ),
            (
                json!({"nodes":[{"id":"build","task":"New"}],"edges":[{"from":"test","to":"absent"}]}),
                "compile",
                "E204",
            ),
        ] {
            let reply = edit(&request(patch));
            assert_eq!(reply["ok"], false, "{reply}");
            assert_eq!(reply["stage"], stage);
            assert_eq!(reply["diagnostics"][0]["code"], code);
            assert!(reply.get("graph").is_none() && reply.get("summary").is_none());
        }
    }

    #[test]
    fn hidden_routes_survive_node_deletion_cascades() {
        for id in ["build", "test"] {
            let mut input = request(json!({
                "nodes": [{"id":id,"delete":true}],
                "edges": [{"from":"build","to":"test","delete":true}]
            }));
            input["graph"]["edges"].as_array_mut().unwrap()
                .push(json!({"from":"test","to":"build","feedback":true}));
            let refused = edit(&input);
            assert_eq!(refused["diagnostics"][0]["code"], "retained-constraint", "{refused}");
            assert!(!refused.to_string().to_lowercase().contains("feedback"));
            assert!(refused.get("graph").is_none());

            input["feedbackEnabled"] = json!(true);
            let applied = edit(&input);
            assert_eq!(applied["ok"], true);
            assert_eq!(applied["graph"]["edges"], json!([]));
        }
    }

    #[test]
    fn offline_hidden_routes_still_protect_their_dependency_path() {
        let mut input = request(json!({"edges":[{"from":"build","to":"test","delete":true}]}));
        input["graph"]["edges"]
            .as_array_mut()
            .unwrap()
            .push(json!({"from":"test","to":"build","feedback":true}));
        let refused = edit(&input);
        assert_eq!(refused["diagnostics"][0]["code"], "E207");
        assert!(!refused.to_string().to_lowercase().contains("feedback"));

        input["patch"] = json!({
            "nodes":[{"id":"middle","task":"Check"}],
            "edges":[{"from":"build","to":"middle"},{"from":"middle","to":"test"}],
        });
        let applied = edit(&input);
        assert_eq!(applied["ok"], true);
        assert_eq!(applied["warnings"], json!([]));
        assert_eq!(
            applied["graph"]["edges"],
            json!([
                {"from":"test","to":"build","feedback":true},
                {"from":"build","to":"middle","feedback":false},
                {"from":"middle","to":"test","feedback":false},
            ])
        );
        assert_eq!(applied["notes"].as_array().unwrap().len(), 2);
    }
}
