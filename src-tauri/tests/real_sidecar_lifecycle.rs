//! End-to-end desktop shell tests against the real compiled `pi-n` backend:
//! - Launches the backend via `BackendSidecar` in dynamic-port desktop mode.
//! - Verifies bundled `PI_N_INSTALLATION_ROOT/dist` serving and Tauri origin access.
//! - Verifies cross-process runtime.lock exclusion, graceful shutdown and restart.
use pi_n_desktop_lib::{
    runtime_lock,
    paths::{backend_binary_name, bundled_node_relpath, resolve_runtime_paths},
    sidecar::{BackendSidecar, ShutdownKind, SidecarConfig},
};
use std::{
    fs,
    io::{Read, Write},
    net::TcpStream,
    path::{Path, PathBuf},
    time::Duration,
};
use tempfile::TempDir;

fn locate_real_backend() -> PathBuf {
    // cargo.mjs retains PI_N_ENV_TEST_* but strips ordinary application settings.
    // An explicit package probe must never fall back to a development build.
    if let Some(path) = std::env::var_os("PI_N_ENV_TEST_BACKEND_BIN")
        .or_else(|| std::env::var_os("PI_N_TEST_BACKEND_BIN"))
    {
        return PathBuf::from(path);
    }
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let target = std::env::var_os("CARGO_TARGET_DIR")
        .or_else(|| std::env::var_os("CARGO_BUILD_TARGET_DIR"))
        .map(|dir| root.join(dir))
        .unwrap_or_else(|| root.join("backend/target"));
    target
        .join(std::env::var_os("CARGO_BUILD_TARGET").unwrap_or_default())
        .join("debug")
        .join(backend_binary_name())
}

fn http_exchange(port: u16, request: &str) -> String {
    let mut stream = TcpStream::connect_timeout(
        &format!("127.0.0.1:{port}").parse().unwrap(),
        Duration::from_secs(5),
    )
    .unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    stream.write_all(request.as_bytes()).unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    response
}

fn check_webview_protocol(port: u16, origin: &str) {
    let cors = format!("Access-Control-Allow-Origin: {origin}\r\n");
    let preflight = http_exchange(
        port,
        &format!(
            "OPTIONS /api/save_graph HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: {origin}\r\n\
             Access-Control-Request-Method: POST\r\n\
             Access-Control-Request-Headers: content-type,x-pi-n-operation,x-pi-n-request-id\r\n\
             Connection: close\r\n\r\n"
        ),
    );
    assert!(preflight.starts_with("HTTP/1.1 204 "), "{preflight}");
    assert!(preflight.contains(&cors), "{preflight}");
    assert!(preflight.contains(
        "Access-Control-Allow-Headers: Content-Type, X-Pi-N-Request-Id, X-Pi-N-Operation\r\n"
    ));

    let post = |command: &str, media: &str| {
        http_exchange(
            port,
            &format!(
                "POST /api/{command} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: {origin}\r\n\
                 Content-Type: {media}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}"
            ),
        )
    };
    // Readiness only gives a port. The WebView must be able to read the epoch
    // over CORS, and stale clients must not learn it even on the same port.
    let media = pi_n_desktop_lib::sidecar::EXPECTED_API_MEDIA_TYPE.trim();
    let read = |command| {
        let reply = post(command, media);
        assert!(reply.starts_with("HTTP/1.1 200 OK"), "{reply}");
        let (headers, body) = reply.split_once("\r\n\r\n").unwrap();
        assert!(reply.contains(&cors), "{reply}");
        assert!(headers.lines().any(|line| {
            line.strip_prefix("Access-Control-Expose-Headers: ").is_some_and(|names| {
                names.split(',').any(|name| name.trim() == "X-Pi-N-Instance")
            })
        }));
        let epoch = headers.lines()
            .find_map(|line| line.strip_prefix("X-Pi-N-Instance: "))
            .filter(|value| !value.trim().is_empty())
            .expect("missing instance");
        let envelope: serde_json::Value = serde_json::from_str(body).unwrap();
        (epoch.to_owned(), envelope.get("result").expect("missing result").clone())
    };
    let (epoch, handshake) = read("operation_epoch");
    assert!(handshake.is_null());
    let (instance, home) = read("snapshot");
    assert_eq!(instance, epoch);
    assert_eq!(home["runId"], "");
    assert_eq!(home["eventCursor"], 0);
    assert_eq!(home["capabilities"]["approve"]["allowed"], false);
    assert_eq!(home["capabilities"]["version"], 0);
    for old in [
        "application/json",
        &media.replace(".v1.", ".v0."),
        &format!("application/vnd.pi-n.v1.{}+json", "0".repeat(64)),
    ] {
        let refused = post("snapshot", old);
        assert!(refused.starts_with("HTTP/1.1 415 "), "{refused}");
        assert!(refused.contains("PROTOCOL_MISMATCH"), "{refused}");
        assert!(refused.contains(&cors), "{refused}");
        assert!(!refused.contains("X-Pi-N-Instance:"));
    }
}

#[test]
fn real_backend_sidecar_lifecycle_and_live_lock_exclusion() {
    let backend = locate_real_backend();
    assert!(
        backend.is_file(),
        "Build the production backend before testing the sidecar: {}",
        backend.display()
    );

    let temp = TempDir::new().unwrap();
    // Use this only with an already verified, freshly unpacked artifact.
    // Exercise the shell resolver without starting the GUI or Git bootstrap.
    let (resources, node) = match std::env::var_os("PI_N_ENV_TEST_DESKTOP_RESOURCES") {
        Some(dir) => {
            let dir = PathBuf::from(dir);
            let paths = resolve_runtime_paths(Some(&dir), None, None, true).unwrap();
            assert_eq!(
                paths.backend_executable.canonicalize().unwrap(),
                backend.canonicalize().unwrap()
            );
            assert_eq!(
                paths.installation_root.canonicalize().unwrap(),
                dir.join("runtime").canonicalize().unwrap()
            );
            let node = paths.bundled_node.unwrap();
            assert_eq!(
                node.canonicalize().unwrap(),
                dir.join(bundled_node_relpath()).canonicalize().unwrap()
            );
            (paths.installation_root, Some(node))
        }
        None => {
            let dir = temp.path().join("staged-runtime");
            fs::create_dir_all(dir.join("dist")).unwrap();
            fs::write(dir.join("dist/index.html"), "<!doctype html><title>Tauri Shell Resource</title>").unwrap();
            (dir, None)
        }
    };
    let index = fs::read_to_string(resources.join("dist/index.html")).unwrap();
    assert!(!index.is_empty());

    let data = temp.path().join("desktop-app-data/data");
    let mut config = SidecarConfig::new(
        backend,
        resources,
        node,
        None,
        data.clone(),
    );
    config
        .extra_env
        .push(("PI_N_DEV_LAZY_PRIMARY".into(), "1".into()));

    let sidecar = BackendSidecar::start(config.clone()).unwrap();
    assert_eq!(
        Path::new(&sidecar.info().data_dir).canonicalize().unwrap(),
        data.canonicalize().unwrap()
    );
    let url = sidecar.backend_url().unwrap();
    let port = sidecar.info().port;
    assert_eq!(url, format!("http://127.0.0.1:{port}"));
    assert_ne!(port, 0);

    // 2. Verify bundled resource static serving and Tauri v2 origin access.
    let index_resp = http_exchange(
        port,
        &format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"),
    );
    assert!(index_resp.starts_with("HTTP/1.1 200 OK"), "{index_resp}");
    assert_eq!(index_resp.split_once("\r\n\r\n").unwrap().1, index);

    for origin in [
        "http://tauri.localhost",
        "https://tauri.localhost",
        "tauri://localhost",
    ] {
        check_webview_protocol(port, origin);
    }

    assert!(runtime_lock::acquire(&data).is_err());
    assert_eq!(sidecar.shutdown(), ShutdownKind::Graceful);
    drop(runtime_lock::acquire(&data).unwrap());
    assert!(data.join("events.sqlite").is_file());

    let desktop_sidecar = BackendSidecar::start(config).unwrap();
    assert_ne!(desktop_sidecar.info().port, 0);
    assert_eq!(
        Path::new(&desktop_sidecar.info().data_dir).canonicalize().unwrap(),
        data.canonicalize().unwrap()
    );
    assert_eq!(desktop_sidecar.shutdown(), ShutdownKind::Graceful);
}
