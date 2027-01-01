//! Pi^n Tauri v2 desktop shell.
//!
//! Owns the Rust `pi-n` backend as a child process using the desktop
//! `app_data_dir()/data` store, exposes the
//! narrow `backend_url` readiness/retry IPC command, wires the Tauri v2 autostart + updater +
//! process relaunch plugins, and shuts down the backend cleanly on exit.
#[cfg(target_os = "macos")]
pub mod macos_notifications;
#[cfg(target_os = "macos")]
pub mod macos_window;
pub mod managed_git;
pub mod paths;
pub use pi_n_host::runtime_lock;
pub mod sidecar;
#[cfg(desktop)]
pub mod terminal;
#[cfg(target_os = "windows")]
mod windows_backdrop;
pub mod windows_dialog;

mod backend;
use pi_n_host::codec;
mod commands;
mod file_drop;
mod image;
mod keep_awake;
mod notifications;
mod platform;
mod tray;
mod updater;

pub use backend::BackendState;
pub use commands::validate_external_url;
pub use image::{detect_desktop_image_extension, sanitize_desktop_image_filename};
#[cfg(target_os = "macos")]
pub(crate) use notifications::handle_desktop_notification_clicked;
pub use notifications::{
    sanitize_notification_text, NotificationClickEvent, PendingNotificationClickState,
    DESKTOP_NOTIFICATION_CLICKED_EVENT,
};
pub use platform::{macos_menu_labels_for_language_tag, MacosMenuLabels};
#[cfg(desktop)]
use std::sync::Arc;
use tauri::{Manager, RunEvent};
pub use tray::{
    launched_from_autostart, tray_labels_for_windows_lang_id, WindowsTrayState,
    WINDOWS_AUTOSTART_ARG,
};
pub use updater::{
    resolve_updater_pubkey, resolve_updater_pubkey_from_sources, validate_minisign_pubkey,
};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.menu(platform::build_macos_app_menu);
    // macOS natively enforces single-instance for `.app` bundles via `RunEvent::Reopen`
    // and uses `tauri-plugin-process::relaunch()` after in-app updates, so only Windows
    // registers `tauri-plugin-single-instance` (waking a tray-hidden instance on relaunch).
    #[cfg(target_os = "windows")]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
        tray::show_main_window(app);
    }));
    let app = builder
        // Serve only a fixed, isolated frame. No imported content or file paths
        // cross IPC, and the main WebView keeps its self-only script policy.
        .register_uri_scheme_protocol("pin-bg", |_, request| {
            let frames = if request.uri().path() == "/web" {
                "https:"
            } else {
                "'none'"
            };
            tauri::http::Response::builder()
                .header("Content-Type", "text/html; charset=utf-8")
                .header("Content-Security-Policy", format!(
                    "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; frame-src {frames}; base-uri 'none'; form-action 'none'"
                ))
                .body(include_bytes!("background.html").as_slice())
                .unwrap()
        })
        .plugin(tauri_plugin_process::init())
        .on_page_load(|webview, payload| {
            if webview.label() == "main"
                && matches!(payload.event(), tauri::webview::PageLoadEvent::Started)
            {
                #[cfg(desktop)]
                if let Some(terminals) = webview
                    .app_handle()
                    .try_state::<Arc<terminal::DesktopTerminals>>()
                {
                    terminals.retire_page();
                }
            }
        })
        .manage(file_drop::FileDrops::default())
        .manage(image::ImageReferences::default())
        .on_window_event(|_window, _event| {
            if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = _event {
                if _window.label() == "main" {
                    _window.state::<file_drop::FileDrops>().register(paths);
                }
            }
            #[cfg(target_os = "macos")]
            if let tauri::WindowEvent::CloseRequested { api, .. } = _event {
                platform::handle_macos_close_requested(_window, api);
            }
            #[cfg(target_os = "windows")]
            if let tauri::WindowEvent::CloseRequested { api, .. } = _event {
                tray::handle_windows_close_requested(_window, api);
            }
        })
        .setup(|app| {
            app.manage(WindowsTrayState::default());
            let windows_autostart = cfg!(target_os = "windows")
                && launched_from_autostart(&std::env::args().collect::<Vec<_>>());
            #[cfg(target_os = "macos")]
            if let Some(window) = app.get_webview_window("main") {
                macos_window::configure_main_window(&window);
            }
            #[cfg(target_os = "windows")]
            {
                if let Some(window) = app.get_webview_window("main") {
                    platform::configure_main_window(&window);
                }
                tray::setup(app, windows_autostart);
            }
            #[cfg(desktop)]
            {
                updater::setup(app)?;
                tray::register_autostart(app);
                notifications::setup(app);
            }
            backend::setup(app, windows_autostart)?;
            app.manage(keep_awake::KeepAwake::load(app.path().app_local_data_dir()?));
            app.manage(PendingNotificationClickState::default());
            #[cfg(target_os = "windows")]
            tray::schedule_windows_startup_reveal(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::backend_url,
            keep_awake::keep_awake_status,
            keep_awake::set_keep_awake,
            commands::git_bootstrap_status,
            commands::retry_git_bootstrap,
            commands::open_external_url,
            commands::pick_desktop_folder,
            file_drop::read_desktop_drop,
            commands::save_conversation_export,
            image::save_desktop_image,
            image::open_desktop_image,
            notifications::send_desktop_notification,
            notifications::desktop_notification_permission_status,
            notifications::request_desktop_notification_permission,
            notifications::open_desktop_notification_settings,
            notifications::take_pending_notification_click,
            commands::terminal_create,
            commands::terminal_ack,
            commands::terminal_write,
            commands::terminal_resize,
            commands::terminal_kill
        ])
        .build(tauri::generate_context!())
        .expect("error while building Pi^n desktop application");

    app.run(|app_handle, event| match event {
        #[cfg(target_os = "macos")]
        RunEvent::Reopen {
            has_visible_windows,
            ..
        } => {
            if !has_visible_windows {
                tray::show_main_window(app_handle);
            }
        }
        RunEvent::Exit => {
            #[cfg(target_os = "windows")]
            windows_dialog::uninstall_webview_dialog_centering();
            #[cfg(desktop)]
            if let Some(terminals) = app_handle.try_state::<Arc<terminal::DesktopTerminals>>() {
                terminals.kill_all();
            }
            if let Some(state) = app_handle.try_state::<BackendState>() {
                state.shutdown();
            }
        }
        _ => {}
    });
}
