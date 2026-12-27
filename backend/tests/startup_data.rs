//! Exercise backend startup against disposable data directories.
use pi_n::{
    model::{Config, EventKind, Graph, Snapshot},
    store::Store,
};
use rusqlite::Connection;
use serde_json::Value;
use std::{
    fs,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    path::Path,
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use tempfile::TempDir;

struct Backend(Child);
impl Drop for Backend {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn start(root: &Path, stderr: &Path) -> (Backend, u16) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    let child = Command::new(env!("CARGO_BIN_EXE_pi-n"))
        .env("PI_N_DATA_DIR", root)
        .env("PI_N_CACHE_DIR", root.join("cache"))
        .env("PI_N_WORKSPACE_PARENT", root.join("workspaces"))
        .env("PI_N_PORT", port.to_string())
        .env("PI_N_DEV_LAZY_PRIMARY", "1")
        .stdout(Stdio::null())
        .stderr(fs::File::create(stderr).unwrap())
        .spawn()
        .unwrap();
    (Backend(child), port)
}

fn bootstrap(backend: &mut Backend, port: u16, stderr: &Path) -> Value {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if let Some(status) = backend.0.try_wait().unwrap() {
            panic!(
                "backend exited {status}: {}",
                fs::read_to_string(stderr).unwrap()
            );
        }
        if let Ok(mut stream) = TcpStream::connect_timeout(
            &format!("127.0.0.1:{port}").parse().unwrap(),
            Duration::from_millis(100),
        ) {
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            stream.write_all(format!("POST /api/bootstrap HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nContent-Type: {}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}", pi_n::api_contract::browser_api_media_type()).as_bytes()).unwrap();
            let mut response = String::new();
            stream.read_to_string(&mut response).unwrap();
            let (headers, body) = response.split_once("\r\n\r\n").unwrap();
            assert!(
                headers.starts_with("HTTP/1.0 200") || headers.starts_with("HTTP/1.1 200"),
                "{response}"
            );
            return serde_json::from_str::<Value>(body).unwrap()["result"].clone();
        }
        assert!(
            Instant::now() < deadline,
            "startup timeout: {}",
            fs::read_to_string(stderr).unwrap()
        );
        thread::sleep(Duration::from_millis(25));
    }
}

#[test]
fn startup_reclaims_idle_published_git_shadow_after_workspace_cleanup() {
    use pi_n::cleanup::{Manifest, Target};
    use pi_n::workspace;

    let temp = TempDir::new().unwrap();
    let root = temp.path().join("data");
    let source = temp.path().join("source");
    fs::create_dir(&source).unwrap();
    workspace::git(&source, &["init", "-q"]).unwrap();
    let name = workspace::shadow_repo_dir(&source).unwrap();
    let name = name.file_name().unwrap().to_str().unwrap();
    let shadow = root.join("shadow_repos").join(name);
    fs::create_dir_all(&shadow).unwrap();
    // Give the leftover directory the age required by the startup sweep.
    assert!(Command::new("node")
        .args(["-e", "require('node:fs').utimesSync(process.argv[1], 1, 1)"])
        .arg(&shadow)
        .status()
        .unwrap()
        .success());

    let run = uuid::Uuid::new_v4().to_string();
    let db = root.join("events.sqlite");
    let store = Store::open(&db).unwrap();
    let mut state = Snapshot {
        run_id: run.clone(),
        ..Default::default()
    };
    let config =
        serde_json::from_value(serde_json::json!({"repository":source,"model":"test"})).unwrap();
    for kind in [
        EventKind::Created {
            goal: String::new(),
            graph: Graph::default(),
            config,
            planning_id: None,
            planning: None,
        },
        EventKind::Routed {
            plan_type: "graph".into(),
            images: None,
        },
        EventKind::PublicationCompleted {
            head: "delivered".into(),
        },
    ] {
        store.append(&mut state, kind).unwrap();
    }
    store
        .remember_cleanup_targets(
            &run,
            &[Target::Shadow {
                root: root.clone(),
                name: name.into(),
                source: Some(source.clone()),
            }]
            .into(),
        )
        .unwrap();
    store
        .enqueue_cleanup(
            &run,
            &Manifest {
                sequence: Some(state.events.last().unwrap().sequence),
                ..Default::default()
            },
        )
        .unwrap();
    store.finish_cleanup(&run).unwrap();
    assert!(store.completed_workspace_runs().unwrap().is_empty());
    drop(store);

    let stderr = temp.path().join("backend.log");
    let (mut backend, port) = start(&root, &stderr);
    let deadline = Instant::now() + Duration::from_secs(15);
    while shadow.exists() {
        assert!(
            Instant::now() < deadline,
            "{}",
            fs::read_to_string(&stderr).unwrap()
        );
        thread::sleep(Duration::from_millis(50));
    }
    let data = bootstrap(&mut backend, port, &stderr);
    assert!(data["conversations"]
        .as_array()
        .unwrap()
        .iter()
        .any(|row| row["runId"] == run));
    assert!(source.join(".git/HEAD").is_file());
}

#[test]
fn server_starts_on_incompatible_data_and_reopens_the_same_new_database() {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("data");
    fs::create_dir(&root).unwrap();
    let original = root.join("events.sqlite");
    {
        let database = Connection::open(&original).unwrap();
        database
            .execute_batch(
                "CREATE TABLE old_events(payload TEXT); INSERT INTO old_events VALUES('preserve');",
            )
            .unwrap();
    }
    let before = fs::read(&original).unwrap();
    fs::write(root.join("config.json"), "old config remains unread").unwrap();
    fs::create_dir_all(root.join("planning/old")).unwrap();
    fs::write(
        root.join("planning/old/summary.json"),
        "old summary remains unread",
    )
    .unwrap();
    let selected = root
        .join("format-v1")
        .canonicalize()
        .unwrap_or_else(|_| root.canonicalize().unwrap().join("format-v1"));
    let stderr = temp.path().join("backend.log");
    let (mut backend, port) = start(&root, &stderr);
    let data = bootstrap(&mut backend, port, &stderr);
    assert_eq!(
        Path::new(data["dataPath"].as_str().unwrap())
            .canonicalize()
            .unwrap(),
        selected
    );
    assert_eq!(data["conversations"].as_array().unwrap().len(), 0);
    assert_eq!(fs::read(&original).unwrap(), before);
    assert!(fs::read_to_string(&stderr)
        .unwrap()
        .contains("previous data is preserved"));
    drop(backend);

    // Persist through the current writer, then verify the real server's next
    // bootstrap selects this store and lists its Run instead of starting empty.
    let source = temp.path().join("source");
    fs::create_dir(&source).unwrap();
    {
        let store = Store::open(&selected.join("events.sqlite")).unwrap();
        let mut state = Snapshot {
            run_id: "retained".into(),
            ..Default::default()
        };
        let config: Config =
            serde_json::from_value(serde_json::json!({"repository":source, "model":"test/model"}))
                .unwrap();
        store
            .append(
                &mut state,
                EventKind::Created {
                    goal: "Retained after restart".into(),
                    graph: Graph {
                        nodes: vec![],
                        edges: vec![],
                    },
                    config,
                    planning_id: None,
                    planning: None,
                },
            )
            .unwrap();
        store
            .append(
                &mut state,
                EventKind::Routed {
                    plan_type: "graph".into(),
                    images: None,
                },
            )
            .unwrap();
        store.select_run(Some("retained")).unwrap();
    }
    let (mut backend, port) = start(&root, &stderr);
    let data = bootstrap(&mut backend, port, &stderr);
    assert_eq!(
        Path::new(data["dataPath"].as_str().unwrap())
            .canonicalize()
            .unwrap(),
        selected
    );
    assert!(data["conversations"]
        .as_array()
        .unwrap()
        .iter()
        .any(|run| run["runId"] == "retained"));
    assert!(!root.join("format-v1-2").exists());
    assert_eq!(fs::read(&original).unwrap(), before);
    assert_eq!(
        fs::read_to_string(root.join("config.json")).unwrap(),
        "old config remains unread"
    );
    assert_eq!(
        fs::read_to_string(root.join("planning/old/summary.json")).unwrap(),
        "old summary remains unread"
    );
}
