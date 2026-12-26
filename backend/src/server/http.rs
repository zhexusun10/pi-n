//! Serve API requests, streams and frontend assets.
use super::*;

// Host is not an authentication mechanism, but an exact loopback authority
// check prevents DNS rebinding from using a remote hostname to reach this API.
pub(super) fn is_trusted_host(host: &str, backend_port: u16) -> bool {
    host == format!("127.0.0.1:{backend_port}") || host == format!("localhost:{backend_port}")
}

fn is_tauri_desktop_origin(origin: &str) -> bool {
    matches!(
        origin,
        "tauri://localhost" | "http://tauri.localhost" | "https://tauri.localhost"
    )
}

#[cfg(test)]
pub(super) fn is_trusted_origin(origin: &str, backend_port: u16) -> bool {
    is_trusted_origin_for(origin, backend_port, false)
}

pub(super) fn is_trusted_origin_for(origin: &str, backend_port: u16, allow_desktop_origins: bool) -> bool {
    let local = ["localhost", "127.0.0.1"];
    if local.iter().any(|host| {
        origin == format!("http://{host}:{backend_port}") || origin == format!("http://{host}:1420")
    }) {
        return true;
    }
    if allow_desktop_origins && is_tauri_desktop_origin(origin) {
        return true;
    }
    // Opt-in for nonstandard frontends only. Never use this to authorize Host.
    std::env::var("PI_N_ALLOWED_ORIGINS")
        .is_ok_and(|allowed| origin_matches_allowlist(origin, &allowed))
}

pub(super) fn origin_matches_allowlist(origin: &str, allowed: &str) -> bool {
    allowed.split(',').any(|entry| {
        let entry = entry.trim();
        if entry == "tauri://localhost" {
            return origin == "tauri://localhost";
        }
        let authority = entry
            .strip_prefix("http://")
            .or_else(|| entry.strip_prefix("https://"));
        authority.is_some_and(|host| {
            !host.is_empty()
                && !host
                    .chars()
                    .any(|c| c.is_whitespace() || matches!(c, '/' | '?' | '#' | '@'))
                && entry == origin
        })
    })
}

pub(super) fn static_asset_path(web_root: &std::path::Path, url: &str) -> Option<PathBuf> {
    let root_metadata = fs::symlink_metadata(web_root).ok()?;
    if root_metadata.file_type().is_symlink() || !root_metadata.is_dir() {
        return None;
    }
    let relative = url.trim_start_matches('/');
    // Reject Windows separators, drive/UNC/device paths and alternate streams
    // on every host, before filesystem access (including network shares).
    if relative.contains(['\\', ':'])
        || relative.chars().any(char::is_control)
        || relative.split('/').any(|part| part == "..")
    {
        return None;
    }
    let path = web_root.join(if relative.is_empty() {
        "index.html"
    } else {
        relative
    });
    crate::path_safety::real_child_path(web_root, &path, true)
        .ok()
        .flatten()
}

fn status_reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        202 => "Accepted",
        204 => "No Content",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        409 => "Conflict",
        415 => "Unsupported Media Type",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
        _ => "OK",
    }
}

fn respond_api_json(
    request: tiny_http::Request,
    status: u16,
    body: &serde_json::Value,
    origin: Option<&str>,
    request_id: &str,
    replayed: bool,
) {
    let payload = body.to_string();
    respond_api_json_bytes(
        request,
        status,
        payload.as_bytes(),
        origin,
        request_id,
        replayed,
    );
}

fn respond_api_json_bytes(
    request: tiny_http::Request,
    status: u16,
    payload: &[u8],
    origin: Option<&str>,
    request_id: &str,
    replayed: bool,
) {
    let mut headers = vec![
        ("Cache-Control", "no-store"),
        ("Content-Type", "application/json"),
        ("X-Pi-N-Events", "1"),
        ("X-Pi-N-Instance", api_transport::instance()),
        ("X-Pi-N-Request-Id", request_id),
        ("X-Pi-N-Replayed", if replayed { "1" } else { "0" }),
    ];
    if let Some(origin) = origin {
        headers.push(("Access-Control-Allow-Origin", origin));
        headers.push((
            "Access-Control-Expose-Headers",
            "X-Pi-N-Events, X-Pi-N-Instance, X-Pi-N-Request-Id, X-Pi-N-Replayed",
        ));
    }
    respond_closed(request, status, &headers, payload);
}

/// tiny_http 0.12's internal TaskPool checks `waiting_tasks == 0` without
/// accounting for queued connections, so a burst of parallel keep-alive
/// sockets (such as initial browser asset loads) can starve waiting sockets
/// behind idle keep-alive readers for several seconds. `Response::add_header`
/// also ignores `Connection`, so write `Connection: close` directly to let
/// loopback clients release the connection immediately after each response.
pub(super) fn respond_closed(request: tiny_http::Request, status: u16, headers: &[(&str, &str)], body: &[u8]) {
    let head = request.method() == &tiny_http::Method::Head;
    let version = if *request.http_version() >= tiny_http::HTTPVersion(1, 1) {
        "HTTP/1.1"
    } else {
        "HTTP/1.0"
    };
    let mut writer = request.into_writer();
    let inline_body = status != 204 && !head && body.len() <= 16 * 1024;
    let mut buffer = Vec::with_capacity(256 + if inline_body { body.len() } else { 0 });
    let _ = write!(
        buffer,
        "{version} {status} {}\r\nConnection: close\r\n",
        status_reason(status)
    );
    if status != 204 {
        let _ = write!(buffer, "Content-Length: {}\r\n", body.len());
    }
    for (name, value) in headers {
        if !name.contains(['\r', '\n']) && !value.contains(['\r', '\n']) {
            let _ = write!(buffer, "{name}: {value}\r\n");
        }
    }
    buffer.extend_from_slice(b"\r\n");
    if inline_body {
        buffer.extend_from_slice(body);
        let _ = writer.write_all(&buffer);
    } else {
        let _ = writer.write_all(&buffer);
        if status != 204 && !head && !body.is_empty() {
            let _ = writer.write_all(body);
        }
    }
    let _ = writer.flush();
}

pub(super) fn read_json_request_body(
    reader: impl std::io::Read,
    max_bytes: usize,
) -> (Vec<u8>, Result<serde_json::Value, String>) {
    let mut raw = Vec::new();
    let parsed = reader
        .take((max_bytes + 1) as u64)
        .read_to_end(&mut raw)
        .map_err(|e| e.to_string())
        .and_then(|_| {
            if raw.len() > max_bytes {
                return Err("Request too large".into());
            }
            serde_json::from_slice::<serde_json::Value>(&raw).map_err(|e| e.to_string())
        });
    (raw, parsed)
}

#[cfg(test)]
pub(super) fn handle_http_request(
    request: tiny_http::Request,
    service: &Arc<Service>,
    web_root: &std::path::Path,
    port: u16,
) {
    handle_http_request_with_options(request, service, web_root, port, false);
}

pub(super) fn handle_http_request_with_options(
    mut request: tiny_http::Request,
    service: &Arc<Service>,
    web_root: &std::path::Path,
    port: u16,
    allow_desktop_origins: bool,
) {
    let req_origin = request
        .headers()
        .iter()
        .find(|h| h.field.equiv("Origin"))
        .map(|h| h.value.as_str().to_string());
    let hosts: Vec<_> = request
        .headers()
        .iter()
        .filter(|h| h.field.equiv("Host"))
        .collect();
    let origins: Vec<_> = request
        .headers()
        .iter()
        .filter(|h| h.field.equiv("Origin"))
        .collect();
    let trusted = hosts.len() == 1
        && is_trusted_host(hosts[0].value.as_str(), port)
        && origins.len() <= 1
        && origins
            .iter()
            .all(|h| is_trusted_origin_for(h.value.as_str(), port, allow_desktop_origins));
    if !trusted {
        respond_closed(
            request,
            403,
            &[("Content-Type", "text/plain; charset=utf-8")],
            b"Untrusted origin",
        );
        return;
    }
    let request_header = request
        .headers()
        .iter()
        .find(|h| h.field.equiv("X-Pi-N-Request-Id"));
    let request_id = request_header
        .map(|h| h.value.as_str())
        .filter(|id| Uuid::parse_str(id).is_ok())
        .map(str::to_owned)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let operation_id = request
        .headers()
        .iter()
        .find(|h| h.field.equiv("X-Pi-N-Operation"))
        .map(|h| h.value.as_str().to_owned());
    if request.method() == &tiny_http::Method::Options {
        let mut headers = vec![
            ("Access-Control-Allow-Methods", "GET, POST, OPTIONS"),
            (
                "Access-Control-Allow-Headers",
                "Content-Type, X-Pi-N-Request-Id, X-Pi-N-Operation",
            ),
        ];
        if let Some(ref origin) = req_origin {
            headers.push(("Access-Control-Allow-Origin", origin.as_str()));
        }
        respond_closed(request, 204, &headers, b"");
        return;
    }
    let url = request.url().split('?').next().unwrap_or("/").to_string();
    if let Some(path) = url.strip_prefix("/ambient/") {
        ambient_hooks::handle(request, path, service);
        return;
    }
    if let Some(endpoint) = url.strip_prefix("/internal/planner/") {
        handle_planner_rpc_request(request, endpoint, req_origin.is_some());
        return;
    }
    if let Some(command) = url.strip_prefix("/api/") {
        if command == "events" && request.method() == &tiny_http::Method::Get {
            let cross_site = request.headers().iter().any(|h| {
                h.field.equiv("Sec-Fetch-Site")
                    && h.value.as_str().eq_ignore_ascii_case("cross-site")
            });
            // WebKit/WebView2 tag Tauri WebView -> loopback EventSource requests
            // with Sec-Fetch-Site: cross-site. Allow only when an explicitly
            // trusted Origin header is present (validated above); continue to
            // reject origin-less cross-site browser requests.
            if cross_site && req_origin.is_none() {
                respond_closed(
                    request,
                    403,
                    &[("Content-Type", "text/plain; charset=utf-8")],
                    b"Cross-site SSE rejected",
                );
                return;
            }
            // Run long-lived `/api/events` SSE off the 32-thread short-request
            // pool (bounded by MAX_SSE_SUBSCRIBERS which evicts oldest clients)
            // so open EventSource tabs can never starve `stop`/`snapshot`.
            let stream = subscribe_runtime_events();
            let origin = req_origin.clone();
            if thread::Builder::new()
                .name("pi-n-sse-client".into())
                .spawn(move || {
                    let _ = respond_sse(request, stream, origin.as_deref(), false);
                })
                .is_err()
            {
                eprintln!("[Pi^n] Failed to spawn SSE client thread");
            }
            return;
        }
        // JSON-only POST + exact Host/Origin checks limit browser access.
        // This is still an unauthenticated, trusted-user local API.
        let mut types = request.headers().iter().filter(|h| h.field.equiv("Content-Type"));
        let media_type = types.next().and_then(|h| h.value.as_str().split(';').next()).unwrap_or("").trim();
        if request.method() != &tiny_http::Method::Post || types.next().is_some() {
            respond_closed(
                request,
                415,
                &[("Content-Type", "text/plain; charset=utf-8")],
                b"JSON POST required",
            );
            return;
        }
        // Local scripts can still send plain JSON. Browser POSTs have an
        // Origin, and the app also marks requests crossing a dev proxy.
        // Check every call before receipts, streaming or service selection.
        let script_json = req_origin.is_none() && request_header.is_none()
            && media_type.eq_ignore_ascii_case("application/json");
        if !script_json && !media_type.eq_ignore_ascii_case(crate::api_contract::browser_api_media_type()) {
            let error = ApiError::new(
                ErrorCode::ProtocolMismatch,
                "The app and backend use incompatible API versions. Restart the backend and reload the app.",
            );
            let (status, body) = api_transport::error_response(error, &request_id);
            respond_api_json(request, status, &body, req_origin.as_deref(), &request_id, false);
            return;
        }

        const MAX_JSON_REQUEST_BYTES: usize = 32 * 1024 * 1024;

        let endpoint = match commands::lookup(command) {
            Ok(endpoint) => endpoint,
            Err(error) => {
                let (status, body) = api_transport::error_response(error, &request_id);
                respond_api_json(request, status, &body, req_origin.as_deref(), &request_id, false);
                return;
            }
        };
        if matches!(endpoint.handler, commands::Handler::TerminalStream) {
            // Session IDs stay in the JSON POST body, never in URLs or the
            // global runtime event broadcast. Stream writers own bounded slots.
            let (_, parsed) = read_json_request_body(request.as_reader(), 4096);
            let stream = match parsed.map_err(ApiError::invalid).and_then(terminal::subscribe) {
                Ok(stream) => stream,
                Err(error) => {
                    let (status, body) = api_transport::error_response(error, &request_id);
                    respond_api_json(request, status, &body, req_origin.as_deref(), &request_id, false);
                    return;
                }
            };
            if thread::Builder::new()
                .name("pi-n-terminal-sse".into())
                .spawn(move || {
                    let _ = respond_sse(request, stream, req_origin.as_deref(), false);
                })
                .is_err()
            {
                eprintln!("[Pi^n] Failed to spawn terminal SSE thread");
            }
            return;
        }
        if matches!(endpoint.handler, commands::Handler::PlanStream) {
            let (_, body_res) =
                read_json_request_body(request.as_reader(), MAX_JSON_REQUEST_BYTES);

            struct StreamPlanRequest {
                receipt_body: serde_json::Value,
                goal: String,
                config: Config,
                plan_mode: Option<String>,
                images: Option<Vec<crate::model::ImageAttachment>>,
                revision_run_id: Option<String>,
                continue_planning_id: Option<String>,
                edit_sequence: Option<i64>,
                extension_draft_id: Option<String>,
                literal_slash: bool,
            }
            let StreamPlanRequest {
                receipt_body,
                goal,
                config,
                plan_mode,
                images,
                revision_run_id,
                continue_planning_id,
                edit_sequence,
                extension_draft_id,
                literal_slash,
            } = match body_res.and_then(|body| {
                let goal: String = argument(&body, "goal")?;
                let config: Config = argument(&body, "config")?;
                // Missing or null is optional. A malformed revision target must
                // fail before dispatch, since None would start a new Run.
                let plan_mode = argument(&body, "mode")?;
                let images = argument(&body, "images")?;
                let revision_run_id = argument::<Option<String>>(&body, "revisionRunId")?;
                let continue_planning_id = argument::<Option<String>>(&body, "continuePlanningId")?;
                let edit_sequence = argument::<Option<i64>>(&body, "editSequence")?;
                if edit_sequence.is_some() && (revision_run_id.is_none() || continue_planning_id.is_some()) {
                    return Err("A Planner replacement must name the edited Run".into());
                }
                let extension_draft_id = argument(&body, "extensionDraftId")?;
                Ok(StreamPlanRequest {
                    literal_slash: argument::<Option<bool>>(&body, "literalSlash")?.unwrap_or_default(),
                    receipt_body: body,
                    goal,
                    config,
                    plan_mode,
                    images,
                    revision_run_id,
                    continue_planning_id,
                    edit_sequence,
                    extension_draft_id,
                })
            }) {
                Ok(parsed) => parsed,
                Err(err) => {
                    let (status, body) = api_transport::error_response(ApiError::invalid(err), &request_id);
                    respond_api_json(
                        request,
                        status,
                        &body,
                        req_origin.as_deref(),
                        &request_id,
                        false,
                    );
                    return;
                }
            };

            if let Err(err) = validate_planning_preflight(&config, plan_mode.as_deref()) {
                let (status, body) = api_transport::error_response(ApiError::invalid(err), &request_id);
                respond_api_json(
                    request,
                    status,
                    &body,
                    req_origin.as_deref(),
                    &request_id,
                    false,
                );
                return;
            }

            static ACTIVE_PLAN_STREAMS: std::sync::atomic::AtomicUsize =
                std::sync::atomic::AtomicUsize::new(0);
            const MAX_ACTIVE_PLAN_STREAMS: usize = 8;
            struct PlanStreamSlot;
            impl Drop for PlanStreamSlot {
                fn drop(&mut self) {
                    ACTIVE_PLAN_STREAMS.fetch_sub(1, Ordering::SeqCst);
                }
            }
            let acquired = ACTIVE_PLAN_STREAMS
                .try_update(Ordering::SeqCst, Ordering::SeqCst, |current| {
                    (current < MAX_ACTIVE_PLAN_STREAMS).then_some(current + 1)
                })
                .is_ok();
            if !acquired {
                let (status, body) = api_transport::error_response(
                    ApiError::new(ErrorCode::CapacityExceeded, "Too many concurrent planning streams"),
                    &request_id,
                );
                respond_api_json(
                    request,
                    status,
                    &body,
                    req_origin.as_deref(),
                    &request_id,
                    false,
                );
                return;
            }
            let plan_stream_slot = Arc::new(PlanStreamSlot);
            let stream_receipt = if let Some(token) = &operation_id {
                match api_transport::begin(token, command, &receipt_body, port, &request_id) {
                    api_transport::Begin::New(guard) => Some(guard.for_service(service, command)),
                    api_transport::Begin::Reply(status, body) => {
                        respond_api_json(
                            request,
                            status,
                            &body,
                            req_origin.as_deref(),
                            &request_id,
                            true,
                        );
                        return;
                    }
                }
            } else {
                None
            };
            let (tx, rx) = std::sync::mpsc::sync_channel(512);
            #[cfg(not(feature = "fixture"))]
            let mut home = None;
            let service_clone = match (revision_run_id.as_deref(), extension_draft_id.as_deref()) {
                (Some(run_id), _) => service_for_run(service, run_id, false),
                #[cfg(not(feature = "fixture"))]
                (None, Some(draft)) => {
                    crate::engine::home::reserve(draft, &config, plan_mode.as_deref()).and_then(|reservation| {
                        let owner = service_for_run(service, reservation.run_id(), true)?;
                        home = Some(reservation);
                        Ok(owner)
                    })
                }
                (None, _) => endpoint.service(service, &receipt_body),
            };
            let service_clone = match service_clone {
                Ok(service) => service,
                Err(error) => {
                    let busy = error.code == ErrorCode::RunLookupBusy;
                    let (status, body) = api_transport::error_response(error.before_planning_admission(), &request_id);
                    if let Some(receipt) = stream_receipt {
                        if busy {
                            receipt.not_dispatched();
                        } else {
                            receipt.finish(status, &body);
                        }
                    }
                    respond_api_json(
                        request,
                        status,
                        &body,
                        req_origin.as_deref(),
                        &request_id,
                        false,
                    );
                    return;
                }
            };

            // Hold the concurrency slot across both the planning worker and SSE
            // writer so early client disconnects cannot bypass the limit.
            let producer_slot = Arc::clone(&plan_stream_slot);
            thread::spawn(move || {
                let _producer_slot = producer_slot;
                let tx_route = tx.clone();
                let tx_plan = tx.clone();
                let tx_preview = tx.clone();
                let result = service_clone.plan_goal_with_admission(
                    goal,
                    literal_slash,
                    config,
                    plan_mode.as_deref(),
                    images,
                    revision_run_id,
                    false,
                    continue_planning_id.as_deref(),
                    edit_sequence,
                    Some(Arc::new(move |graph: &Graph| {
                        send_sse_event(
                            &tx_preview,
                            "graph_preview",
                            &serde_json::json!({ "graph": graph }),
                            false,
                        );
                    })),
                    |run_id, planning_id| {
                        if let Some(receipt) = &stream_receipt {
                            receipt.planner_started(run_id, planning_id);
                        }
                        #[cfg(not(feature = "fixture"))]
                        if let Some(reservation) = home.take() {
                            reservation.commit();
                        }
                        send_sse_event(
                            &tx,
                            "run_started",
                            &serde_json::json!({"runId": run_id, "planningId": planning_id}),
                            false,
                        )
                    },
                    |route| {
                        send_sse_event(
                            &tx_route,
                            "route_decision",
                            &serde_json::json!({ "planType": route.plan_type }),
                            false,
                        );
                    },
                    |line| {
                        let frame = crate::api_contract::PlannerOutputFrame::from_line(line);
                        if let Ok(value) = serde_json::to_value(frame) {
                            send_sse_event(&tx_plan, "planner", &value, true);
                        }
                    },
                );

                match result {
                    Ok(snapshot) => match snapshot_metadata(&snapshot) {
                        Ok(projected) => {
                            if let Some(receipt) = stream_receipt {
                                receipt.finish(
                                    200,
                                    &serde_json::json!({"result":{"snapshot":projected}}),
                                );
                            }
                            send_sse_event(
                                &tx,
                                "complete",
                                &serde_json::json!({ "snapshot": projected }),
                                false,
                            );
                        }
                        Err(error) => {
                            let (status, body) = api_transport::error_response(ApiError::internal(error), &request_id);
                            if let Some(receipt) = stream_receipt {
                                receipt.finish(status, &body);
                            }
                            send_sse_event(&tx, "error", &body, false);
                        }
                    },
                    Err((err, summary)) => {
                        let (status, mut body) = api_transport::error_response(err, &request_id);
                        if let Some(summary) = summary {
                            body["planningId"] = serde_json::json!(summary.planning_id);
                            body["summary"] = serde_json::json!(summary);
                        }
                        if let Some(receipt) = stream_receipt {
                            receipt.finish(status, &body);
                        }
                        send_sse_event(&tx, "error", &body, false);
                    }
                }
                // Non-blocking EOF marker: if the bounded channel is full due to
                // a stalled client, dropping `tx` still closes the stream cleanly
                // without hanging this producer thread.
                let _ = tx.try_send(Vec::new());
            });

            let stream = SseStreamReceiver {
                rx,
                current: Vec::new(),
                pos: 0,
                subscriber_id: None,
                closed: None,
            };
            let origin = req_origin.clone();
            if thread::Builder::new()
                .name("pi-n-plan-sse".into())
                .spawn(move || {
                    let _slot = plan_stream_slot;
                    let _ = respond_sse(request, stream, origin.as_deref(), true);
                })
                .is_err()
            {
                eprintln!("[Pi^n] Failed to spawn planning SSE thread");
            }
            return;
        }

        let (raw_input, parsed) =
            read_json_request_body(request.as_reader(), MAX_JSON_REQUEST_BYTES);
        // Raster previews keep the JSON-only POST/Host/Origin boundary. A model
        // <img src="/api/..."> cannot trigger a filesystem read via a GET.
        let parsed = parsed.map_err(ApiError::invalid);
        if let commands::Handler::Image(read) = endpoint.handler {
            let result = parsed.and_then(|body| read(&endpoint.service(service, &body)?, &body));
            let (bytes, mime) = match result {
                Ok(image) => image,
                Err(error) => {
                    let (status, body) = api_transport::error_response(error, &request_id);
                    respond_api_json(request, status, &body, req_origin.as_deref(), &request_id, false);
                    return;
                }
            };
            let mut headers = vec![
                ("Content-Type", mime),
                ("Cache-Control", "no-store"),
                ("X-Content-Type-Options", "nosniff"),
            ];
            if mime == "image/svg+xml" {
                headers.push(("Content-Security-Policy", "sandbox"));
            }
            if let Some(ref origin) = req_origin {
                headers.push(("Access-Control-Allow-Origin", origin.as_str()));
            }
            respond_closed(request, 200, &headers, &bytes);
            return;
        }
        let mut receipt = None;
        let mut replay = None;
        let result = parsed.and_then(|body| {
            if endpoint.needs_receipt(&body) {
                if let Some(token) = &operation_id {
                    match api_transport::begin(token, command, &body, port, &request_id) {
                        api_transport::Begin::New(guard) => receipt = Some(guard.for_service(service, command)),
                        api_transport::Begin::Reply(status, body) => {
                            replay = Some((status, body));
                            return Ok(serde_json::Value::Null);
                        }
                    }
                }
            }
            if let Some(snapshot) = endpoint.cold_read(service, &body)? {
                return Ok(snapshot);
            }
            let scoped = endpoint.service(service, &body).inspect_err(|error| {
                if error.code == ErrorCode::RunLookupBusy {
                    if let Some(guard) = receipt.take() {
                        guard.not_dispatched();
                    }
                }
            })?;
            endpoint.dispatch(&scoped, body)
        });
        let replayed = replay.is_some();
        // Move the projection into its envelope. json! would serialize an
        // already-built Value into a second tree before encoding the response.
        let success = |value| (200, serde_json::Value::Object(serde_json::Map::from_iter([
            ("result".to_owned(), value),
        ])));
        let (status, body) = replay.unwrap_or_else(|| match result {
            Ok(value) => success(value),
            Err(error) => {
                let input = std::str::from_utf8(&raw_input).unwrap_or_default();
                match busy_snapshot_poll(endpoint.is_poll(), input, error.code) {
                    Some(result) => success(result),
                    None => api_transport::error_response(error, &request_id),
                }
            }
        });
        let encode = (crate::trace_enabled() && matches!(command, "bootstrap" | "snapshot" | "snapshot_if_changed"))
            .then(std::time::Instant::now);
        let payload = body.to_string();
        if let Some(started) = encode {
            let result = &body["result"];
            let kind = if status != 200 { "error" }
                else if !endpoint.is_poll() || !result["snapshot"].is_null() { "full" }
                else if !result["delta"].is_null() { "delta" }
                else if result["busy"] == true { "busy" } else { "unchanged" };
            eprintln!("[Pi^n] [SnapshotWire] command={command} kind={kind} bytes={} encode_us={}",
                payload.len(), started.elapsed().as_micros());
        }
        if let Some(receipt) = receipt {
            receipt.finish_with_size(status, &body, payload.len());
        }
        respond_api_json_bytes(
            request,
            status,
            payload.as_bytes(),
            req_origin.as_deref(),
            &request_id,
            replayed,
        );
    } else {
        let Some(path) = static_asset_path(web_root, &url) else {
            respond_closed(request, 404, &[], b"");
            return;
        };
        let mime = match path
            .extension()
            .and_then(|s| s.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref()
        {
            Some("html") => "text/html; charset=utf-8",
            Some("js" | "mjs") => "text/javascript; charset=utf-8",
            Some("css") => "text/css; charset=utf-8",
            Some("json") => "application/json; charset=utf-8",
            Some("svg") => "image/svg+xml",
            Some("png") => "image/png",
            Some("jpg" | "jpeg") => "image/jpeg",
            Some("gif") => "image/gif",
            Some("webp") => "image/webp",
            Some("ico") => "image/x-icon",
            Some("woff2") => "font/woff2",
            Some("woff") => "font/woff",
            Some("ttf") => "font/ttf",
            Some("wasm") => "application/wasm",
            _ => "application/octet-stream",
        };
        let cache_control = if url.starts_with("/assets/") {
            "public, max-age=31536000, immutable"
        } else {
            "no-cache"
        };
        match fs::read(path) {
            Ok(bytes) => {
                respond_closed(
                    request,
                    200,
                    &[("Content-Type", mime), ("Cache-Control", cache_control)],
                    &bytes,
                );
            }
            Err(_) => {
                respond_closed(
                    request,
                    404,
                    &[("Content-Type", "text/plain; charset=utf-8")],
                    b"Run npm run build to build the frontend",
                );
            }
        }
    }
}
