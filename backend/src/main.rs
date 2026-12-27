use std::io::{self, Read};

fn main() {
    // Packaging must be able to check a prebuilt sidecar without opening a store.
    if std::env::args().nth(1).as_deref() == Some("--browser-api-media-type") {
        println!("{}", pi_n::api_contract::browser_api_media_type());
        return;
    }
    // Standalone clients use the same offline registry as the generated app.
    if std::env::args().nth(1).as_deref() == Some("--api-inventory") {
        println!("{}", pi_n::api_contract::command_inventory());
        return;
    }
    if std::env::args().nth(1).as_deref() == Some("--pi-n-env-tool") {
        let status = match pi_n::environment_discovery::tool(std::env::args().skip(2).collect())
        {
            Ok(status) => status,
            Err(error) => {
                eprintln!("Native environment observation refused: {error}");
                1
            }
        };
        std::process::exit(status);
    }

    #[cfg(not(feature = "fixture"))]
    if std::env::args().nth(1).as_deref() == Some("--acp-compile") {
        pi_n::server::run_acp_compile();
        return;
    }

    if std::env::args().nth(1).as_deref() == Some("--check-hook") {
        let report = pi_n::server::check_hook_report(&std::env::args().skip(2).collect::<Vec<_>>());
        println!("{report}");
        if !matches!(report["status"].as_str(), Some("active" | "finished")) {
            std::process::exit(1);
        }
        return;
    }
    if std::env::args().nth(1).as_deref() == Some("--build-identity") {
        let revision = env!("PI_N_BUILD_COMMIT");
        if env!("PI_N_BUILD_DIRTY") == "0" {
            println!("{revision}");
        } else {
            println!("dirty:{revision}");
        }
        return;
    }

    if std::env::args().nth(1).as_deref() == Some("--compile") {
        let mut input = String::new();
        io::stdin()
            .read_to_string(&mut input)
            .expect("Cannot read graph");
        let result = serde_json::from_str::<serde_json::Value>(&input).and_then(|value| {
            let graph = serde_json::from_value(value["graph"].clone())?;
            let previous: Option<pi_n::model::Graph> = value
                .get("previousGraph")
                .filter(|graph| !graph.is_null())
                .map(|graph| serde_json::from_value(graph.clone()))
                .transpose()?;
            let revision: Option<pi_n::runtime::PlannerRevisionContext> = value
                .get("revisionContext")
                .filter(|context| !context.is_null())
                .map(|context| serde_json::from_value(context.clone()))
                .transpose()?;
            // Runtime-state constraint passed by the Planner tool boundary:
            // nodes whose results this run already published cannot be removed.
            let unremovable: Vec<String> = value["unremovableNodes"]
                .as_array()
                .map(|names| {
                    names
                        .iter()
                        .filter_map(|name| name.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            let output = pi_n::compiler::compile_with_context(
                &graph,
                previous.as_ref(),
                value["finalCheck"].as_bool().unwrap_or(true),
                &unremovable,
                revision.as_ref(),
            );
            serde_json::to_value(output)
        });
        println!("{}", result.unwrap_or_else(|error| serde_json::json!({ "diagnostics": [{ "code": "E000", "message": error.to_string() }] })));
        return;
    }
    if std::env::args().nth(1).as_deref() == Some("--cleanup-workspaces") {
        if let Err(error) =
            pi_n::maintenance::cleanup_workspaces(std::env::args().skip(2).collect())
        {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return;
    }

    let mut options = pi_n::server::ServerOptions::from_env();
    let mut arguments = std::env::args().skip(1);
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "--desktop-sidecar" => {
                let release = arguments.next();
                let media_type = arguments.next();
                options = pi_n::server::ServerOptions::desktop_sidecar(
                    release.as_deref().unwrap_or_default(),
                    media_type.as_deref().unwrap_or_default(),
                ).unwrap_or_else(|error| {
                    eprintln!("{error}");
                    std::process::exit(1);
                });
            }
            "--ready-protocol" => {
                options.emit_ready = true;
            }
            "--stdin-shutdown" => {
                options.shutdown_on_stdin_eof = true;
            }
            _ => {
                eprintln!("Unknown Pi^n argument: {argument}");
                std::process::exit(1);
            }
        }
    }

    if let Err(error) = pi_n::server::run_with_options(options) {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
