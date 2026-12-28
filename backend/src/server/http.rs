//! Serve API requests, streams and frontend assets.
use super::*;
mod json;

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
    epoch: &str,
) {
    let payload = body.to_string();
    respond_api_json_bytes(
        request,
        status,
        payload.as_bytes(),
        origin,
        request_id,
        replayed,
        epoch,
    );
}

fn respond_api_json_bytes(
    request: tiny_http::Request,
    status: u16,
    payload: &[u8],
    origin: Option<&str>,
    request_id: &str,
    replayed: bool,
    epoch: &str,
) {
    let mut headers = vec![
        ("Cache-Control", "no-store"),
        ("Content-Type", "application/json"),
        ("X-Pi-N-Request-Id", request_id),
        ("X-Pi-N-Replayed", if replayed { "1" } else { "0" }),
    ];
    if !epoch.is_empty() {
        headers.push(("X-Pi-N-Events", "1"));
        headers.push(("X-Pi-N-Instance", epoch));
    }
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
) -> Result<serde_json::Value, String> {
    let mut raw = Vec::new();
    reader.take((max_bytes + 1) as u64)
        .read_to_end(&mut raw)
        .map_err(|e| e.to_string())?;
    if raw.len() > max_bytes {
        return Err("Request too large".into());
    }
    json::decode(&raw)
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
    let mut request_headers = request.headers().iter().filter(|h| h.field.equiv("X-Pi-N-Request-Id"));
    let request_header = request_headers.next();
    let correlation = request_header.map(|h| h.value.as_str())
        .filter(|id| Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == *id));
    let valid_correlation = correlation.is_some() && request_headers.next().is_none();
    let request_id = correlation.map(str::to_owned).unwrap_or_else(|| Uuid::new_v4().to_string());
    let mut tokens = request.headers().iter().filter(|h| h.field.equiv("X-Pi-N-Operation"));
    let operation_id = tokens.next().map(|h| h.value.as_str().to_owned());
    let duplicate_token = tokens.next().is_some();
    if request.method() == &tiny_http::Method::Options {
        let mut headers = vec![
            ("Access-Control-Allow-Methods", "GET, POST, OPTIONS"),
            // Cache only permission to send these headers. Every actual
            // request still checks Host, Origin, contract and identity.
            ("Access-Control-Max-Age", "300"),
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
            let Ok(receipts) = receipt_owner(service) else {
                respond_closed(request, 503, &[], b"Service unavailable");
                return;
            };
            let stream = subscribe_runtime_events();
            let origin = req_origin.clone();
            let epoch = receipts.epoch().to_owned();
            if thread::Builder::new()
                .name("pi-n-sse-client".into())
                .spawn(move || {
                    let _ = respond_sse(request, stream, origin.as_deref(), false, &epoch);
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
        // Every client speaks the same protocol. Absence of Origin or identity
        // headers never selects a different transport or exempts a write.
        if !media_type.eq_ignore_ascii_case(crate::api_contract::browser_api_media_type()) {
            let error = ApiError::new(
                ErrorCode::ProtocolMismatch,
                "The app and backend use incompatible API versions. Restart the backend and reload the app.",
            );
            let (status, body) = api_transport::error_response(error, &request_id);
            // An incompatible page must not even discover a new receipt
            // epoch on a reused port, much less reserve or replay a write.
            respond_api_json(request, status, &body, req_origin.as_deref(), &request_id, false, "");
            return;
        }

        let endpoint = match commands::lookup(command) {
            Ok(endpoint) => endpoint,
            Err(error) => {
                let (status, body) = api_transport::error_response(error, &request_id);
                respond_api_json(request, status, &body, req_origin.as_deref(), &request_id, false, "");
                return;
            }
        };
        // Apply the same policy before service selection, stream admission or
        // receipt reservation. A missing UI marker never changes the channel.
        use crate::api_contract::RequestIdentity;
        let limit = if matches!(endpoint.handler, commands::Handler::TerminalStream | commands::Handler::TuiStream) {
            protocol::MAX_TERMINAL_STREAM_BYTES
        } else {
            protocol::MAX_REQUEST_BYTES
        };
        let parsed = read_json_request_body(request.as_reader(), limit);
        let body = match parsed.and_then(|body| {
            endpoint.validate_request(&body, |identity| {
                match identity {
                    RequestIdentity::ConnectionToken if operation_id.is_none() =>
                        return Err("Missing operation identity for write".into()),
                    RequestIdentity::Read | RequestIdentity::BusinessRequestId if operation_id.is_some() =>
                        return Err("Unexpected operation token".into()),
                    _ => {}
                }
                if duplicate_token || (identity != RequestIdentity::Read && !valid_correlation) {
                    return Err("Missing or invalid request identity".into());
                }
                Ok(())
            })?;
            Ok(body)
        }) {
            Ok(body) => body,
            Err(err) => {
                let (status, body) = api_transport::error_response(ApiError::invalid(err), &request_id);
                respond_api_json(request, status, &body, req_origin.as_deref(), &request_id, false, "");
                return;
            }
        };
        // Looking up the owner can attach a lazy registry. Reject malformed
        // identity envelopes before that step, even on a cold connection.
        let Ok(receipts) = receipt_owner(service) else {
            respond_closed(request, 503, &[], b"Service unavailable");
            return;
        };
        let epoch = receipts.epoch();
        // Resolve once for both JSON and streaming writes. In particular,
        // neither a stale token nor a replay may start Planner preflight
        // (which can warm native resources and query the model catalog).
        let mut receipt = if let Some(token) = &operation_id {
            match receipts.begin(token, endpoint, &body, port, &request_id) {
                api_transport::Begin::New(guard) => Some(guard),
                api_transport::Begin::Reply(status, reply) => {
                    respond_api_json(request, status, &reply, req_origin.as_deref(), &request_id, true, epoch);
                    return;
                }
            }
        } else {
            None
        };
        if matches!(endpoint.handler, commands::Handler::TerminalStream | commands::Handler::TuiStream) {
            // Session IDs stay in the JSON POST body, never in URLs or the
            // global runtime event broadcast. Stream writers own bounded slots.
            let subscription: ApiResult<Box<dyn std::io::Read + Send>> = match endpoint.handler {
                commands::Handler::TuiStream => crate::engine::session_ui::tui::subscribe(&body)
                    .map(|stream| Box::new(stream) as _),
                _ => terminal::subscribe(body).map(|stream| Box::new(stream) as _),
            };
            let stream = match subscription {
                Ok(stream) => stream,
                Err(error) => {
                    let (status, body) = api_transport::error_response(error, &request_id);
                    respond_api_json(request, status, &body, req_origin.as_deref(), &request_id, false, epoch);
                    return;
                }
            };
            let epoch = epoch.to_owned();
            if thread::Builder::new()
                .name("pi-n-surface-sse".into())
                .spawn(move || {
                    let _ = respond_sse(request, stream, req_origin.as_deref(), false, &epoch);
                })
                .is_err()
            {
                eprintln!("[Pi^n] Failed to spawn terminal SSE thread");
            }
            return;
        }
        if matches!(endpoint.handler, commands::Handler::PlanStream) {
            let turn = match TurnRequest::decode(&body).and_then(|turn| {
                validate_planning_preflight(&turn.config, Some(turn.target.mode()))?;
                Ok(turn)
            }) {
                Ok(turn) => turn,
                Err(err) => {
                    let (status, reply) = api_transport::error_response(ApiError::invalid(err), &request_id);
                    if let Some(receipt) = receipt {
                        receipt.finish(status, &reply);
                    }
                    respond_api_json(request, status, &reply, req_origin.as_deref(), &request_id, false, epoch);
                    return;
                }
            };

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
                if let Some(receipt) = receipt {
                    receipt.finish(status, &body);
                }
                respond_api_json(request, status, &body, req_origin.as_deref(), &request_id, false, epoch);
                return;
            }
            let plan_stream_slot = Arc::new(PlanStreamSlot);
            let mut stream_receipt = receipt;
            let (tx, rx) = std::sync::mpsc::sync_channel(512);
            #[cfg(not(feature = "fixture"))]
            let mut home = None;
            let service_clone = match &turn.target {
                #[cfg(not(feature = "fixture"))]
                TurnTarget::New { draft: Some(draft), mode } => {
                    crate::engine::home::reserve(draft, &turn.config, Some(mode), &turn.goal, turn.images.as_deref()).and_then(|reservation| {
                        let owner = service_for_run(service, reservation.run_id(), true)?;
                        home = Some(reservation);
                        Ok(owner)
                    })
                }
                TurnTarget::New { .. } => endpoint.service(service, &body),
                target => service_for_run(service, target.run_id().expect("existing Run"), false),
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
                        epoch,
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
                let result = turn.submit(&service_clone, PlannerCallbacks {
                    preview: Some(Arc::new(move |graph: &Graph| {
                        send_sse_event(
                            &tx_preview,
                            "graph_preview",
                            &serde_json::json!({ "graph": graph }),
                            false,
                        );
                    })),
                    started: &mut |run_id, planning_id| {
                        if let Some(receipt) = &mut stream_receipt {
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
                    route: &mut |route| {
                        send_sse_event(
                            &tx_route,
                            "route_decision",
                            &serde_json::json!({ "planType": route.plan_type }),
                            false,
                        );
                    },
                    line: &mut |line| {
                        let frame = crate::api_contract::PlannerOutputFrame::from_line(line);
                        if let Ok(value) = serde_json::to_value(frame) {
                            send_sse_event(&tx_plan, "planner", &value, true);
                        }
                    },
                });

                match result {
                    Ok(snapshot) => match run_queries::captured_metadata(&snapshot) {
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
                            body["summary"] = serde_json::json!(crate::snapshot_view::planner_summary(&summary));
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
            let epoch = epoch.to_owned();
            if thread::Builder::new()
                .name("pi-n-plan-sse".into())
                .spawn(move || {
                    let _slot = plan_stream_slot;
                    let _ = respond_sse(request, stream, origin.as_deref(), true, &epoch);
                })
                .is_err()
            {
                eprintln!("[Pi^n] Failed to spawn planning SSE thread");
            }
            return;
        }

        // Raster previews keep the JSON-only POST/Host/Origin boundary. A model
        // <img src="/api/..."> cannot trigger a filesystem read via a GET.
        if let commands::Handler::Image(read) = endpoint.handler {
            let result = endpoint.service(service, &body).and_then(|scoped| read(&scoped, &body));
            let (bytes, mime) = match result {
                Ok(image) => image,
                Err(error) => {
                    let (status, body) = api_transport::error_response(error, &request_id);
                    respond_api_json(request, status, &body, req_origin.as_deref(), &request_id, false, epoch);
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
        let poll_version = if endpoint.is_poll() { body["version"].as_str().map(str::to_owned) } else { None };
        let result = (|| {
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
            endpoint.dispatch_admitted(&scoped, body, receipt.as_mut())
        })();
        // Move the projection into its envelope. json! would serialize an
        // already-built Value into a second tree before encoding the response.
        let success = |value| (200, serde_json::Value::Object(serde_json::Map::from_iter([
            ("result".to_owned(), value),
        ])));
        let (status, body) = match result {
            Ok(value) => success(value),
            Err(error) => {
                match busy_snapshot_poll(endpoint.is_poll(), poll_version.as_deref().unwrap_or_default(), error.code) {
                    Some(result) => success(result),
                    None => api_transport::error_response(error, &request_id),
                }
            }
        };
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
            false,
            epoch,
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
