//! Launch-at-login, hide/restore and explicit quit share one tray state.
#[cfg(target_os = "windows")]
use crate::{
    platform::{mark_windows_webview_autostart, set_windows_webview_hidden_state},
    BackendState,
};
use std::sync::atomic::{AtomicBool, Ordering};
#[cfg(desktop)]
use tauri::Manager;

pub const WINDOWS_AUTOSTART_ARG: &str = "--autostart";

pub fn launched_from_autostart(args: &[String]) -> bool {
    args.iter().skip(1).any(|arg| arg == WINDOWS_AUTOSTART_ARG)
}

pub fn tray_labels_for_windows_lang_id(lang_id: u16) -> (&'static str, &'static str) {
    // Primary language ID sits in the low 10 bits; 0x04 is LANG_CHINESE.
    if (lang_id & 0x03ff) == 0x0004 {
        ("显示 Pi^n", "退出 Pi^n")
    } else {
        ("Show Pi^n", "Quit Pi^n")
    }
}

#[cfg(desktop)]
fn build_autostart_plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    #[cfg(target_os = "windows")]
    let args: Option<Vec<&'static str>> = Some(vec![WINDOWS_AUTOSTART_ARG]);
    #[cfg(not(target_os = "windows"))]
    let args: Option<Vec<&'static str>> = None;
    tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, args)
}

#[derive(Default)]
pub struct WindowsTrayState {
    tray_available: AtomicBool,
    hidden_to_tray: AtomicBool,
    quitting: AtomicBool,
}

impl WindowsTrayState {
    pub fn set_tray_available(&self, available: bool) {
        self.tray_available.store(available, Ordering::Release);
    }

    pub fn should_hide_on_close(&self) -> bool {
        self.tray_available.load(Ordering::Acquire) && !self.quitting.load(Ordering::Acquire)
    }

    pub fn mark_hidden_to_tray(&self) {
        self.hidden_to_tray.store(true, Ordering::Release);
    }

    pub fn mark_restored(&self) {
        self.hidden_to_tray.store(false, Ordering::Release);
    }

    pub fn is_hidden_to_tray(&self) -> bool {
        self.hidden_to_tray.load(Ordering::Acquire)
    }

    pub fn mark_quitting(&self) {
        self.quitting.store(true, Ordering::Release);
        self.hidden_to_tray.store(false, Ordering::Release);
    }
}

#[cfg(target_os = "windows")]
const WINDOWS_TRAY_ID: &str = "pi-n-tray";
#[cfg(target_os = "windows")]
const WINDOWS_TRAY_SHOW_ID: &str = "tray-show";
#[cfg(target_os = "windows")]
const WINDOWS_TRAY_QUIT_ID: &str = "tray-quit";

#[cfg(target_os = "windows")]
pub(crate) fn handle_windows_close_requested(window: &tauri::Window, api: &tauri::CloseRequestApi) {
    if window.label() != "main" {
        return;
    }
    let app_handle = window.app_handle();
    let should_hide = app_handle
        .try_state::<WindowsTrayState>()
        .map(|state| state.should_hide_on_close())
        .unwrap_or(false);
    if !should_hide {
        return;
    }
    api.prevent_close();
    if let Some(state) = app_handle.try_state::<WindowsTrayState>() {
        state.mark_hidden_to_tray();
    }
    // Tauri's `Window::hide()` only hides the outer Win32 HWND (`ShowWindow(SW_HIDE)`),
    // which does NOT set WebView2's `ICoreWebView2Controller::IsVisible` to `FALSE`.
    // Explicitly setting `IsVisible(false)` + low memory target triggers
    // `document.hidden = true` + `visibilitychange` (closing SSE) and stops WebView2 GPU compositing,
    // matching macOS hidden-window optimization.
    if let Some(webview_window) = app_handle.get_webview_window("main") {
        set_windows_webview_hidden_state(&webview_window, true);
    }
    let _ = window.hide();
}

#[cfg(target_os = "windows")]
fn quit_windows_app(app_handle: &tauri::AppHandle) {
    if let Some(tray_state) = app_handle.try_state::<WindowsTrayState>() {
        tray_state.mark_quitting();
    }
    if let Some(state) = app_handle.try_state::<BackendState>() {
        state.begin_shutdown();
    }
    let _ = app_handle.remove_tray_by_id(WINDOWS_TRAY_ID);
    let handle = app_handle.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(state) = handle.try_state::<BackendState>() {
            state.shutdown();
        }
        handle.exit(0);
    });
}

#[cfg(target_os = "windows")]
fn setup_windows_tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::{
        menu::{MenuBuilder, MenuItemBuilder},
        tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    };

    let lang_id = unsafe { windows_sys::Win32::Globalization::GetUserDefaultUILanguage() };
    let (show_label, quit_label) = tray_labels_for_windows_lang_id(lang_id);
    let show_item = MenuItemBuilder::with_id(WINDOWS_TRAY_SHOW_ID, show_label).build(app)?;
    let quit_item = MenuItemBuilder::with_id(WINDOWS_TRAY_QUIT_ID, quit_label).build(app)?;
    let menu = MenuBuilder::new(app)
        .item(&show_item)
        .separator()
        .item(&quit_item)
        .build()?;

    let mut builder = TrayIconBuilder::with_id(WINDOWS_TRAY_ID)
        .tooltip("Pi^n")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app_handle, event| match event.id().as_ref() {
            WINDOWS_TRAY_SHOW_ID => show_main_window(app_handle),
            WINDOWS_TRAY_QUIT_ID => quit_windows_app(app_handle),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
            | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => {
                show_main_window(tray.app_handle());
            }
            _ => {}
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder.build(app)?;
    Ok(())
}

#[cfg(desktop)]
pub(crate) fn show_main_window(app_handle: &tauri::AppHandle) {
    #[cfg(target_os = "macos")]
    let _ = app_handle.show();
    #[cfg(target_os = "windows")]
    if let Some(state) = app_handle.try_state::<WindowsTrayState>() {
        state.mark_restored();
    }
    if let Some(window) = app_handle.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        #[cfg(target_os = "windows")]
        set_windows_webview_hidden_state(&window, false);
        let _ = window.set_focus();
    }
}

#[cfg(target_os = "windows")]
pub(crate) fn schedule_windows_startup_reveal(app_handle: &tauri::AppHandle) {
    let fallback_handle = app_handle.clone();
    if let Err(error) = std::thread::Builder::new()
        .name("pi-n-startup-window".to_string())
        .spawn(move || {
            // The frontend normally shows the window after mounting its shell.
            // A failed JS import/IPC must not leave an invisible running app.
            std::thread::sleep(std::time::Duration::from_secs(5));
            let Some(window) = fallback_handle.get_webview_window("main") else {
                return;
            };
            // Never restore a window the user has already minimized or hidden to the tray.
            // Failed state queries also leave its current visibility untouched.
            let hidden_to_tray = fallback_handle
                .try_state::<WindowsTrayState>()
                .map(|state| state.is_hidden_to_tray())
                .unwrap_or(false);
            if !hidden_to_tray
                && matches!(window.is_visible(), Ok(false))
                && matches!(window.is_minimized(), Ok(false))
            {
                eprintln!(
                    "[Pi^n-desktop] Frontend window reveal timed out; showing the main window"
                );
                set_windows_webview_hidden_state(&window, false);
                if let Err(error) = window.show() {
                    eprintln!("[Pi^n-desktop] Failed to show the main window: {error}");
                }
            }
        })
    {
        eprintln!("[Pi^n-desktop] Failed to start window reveal watchdog: {error}");
        if let Some(window) = app_handle.get_webview_window("main") {
            let _ = window.show();
        }
    }
}

#[cfg(target_os = "windows")]
pub(crate) fn setup(app: &tauri::App, windows_autostart: bool) {
    match setup_windows_tray(app) {
        Ok(()) => {
            if let Some(tray_state) = app.try_state::<WindowsTrayState>() {
                tray_state.set_tray_available(true);
                if windows_autostart {
                    tray_state.mark_hidden_to_tray();
                }
            }
        }
        Err(error) => {
            eprintln!(
                "[Pi^n-desktop] Warning: failed to register Windows system tray icon (close will exit normally): {error}"
            );
        }
    }
    if windows_autostart {
        if let Some(window) = app.get_webview_window("main") {
            let start_hidden = app.state::<WindowsTrayState>().is_hidden_to_tray();
            mark_windows_webview_autostart(&window, start_hidden);
        }
    }
}

#[cfg(desktop)]
pub(crate) fn register_autostart(app: &tauri::App) {
    // Register user-level launch-at-login support (macOS LaunchAgent /
    // Windows HKCU Run) without altering OS registration on startup.
    // Plugin init errors stay non-fatal so app startup never breaks
    // and Settings surfaces an explicit diagnostic if queried.
    if let Err(error) = app.handle().plugin(build_autostart_plugin()) {
        eprintln!(
            "[Pi^n-desktop] Warning: failed to register autostart plugin (continuing startup): {error}"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(desktop)]
    #[test]
    fn build_autostart_plugin_registers_autostart_namespace_without_side_effects() {
        use tauri::plugin::Plugin;
        let plugin = build_autostart_plugin::<tauri::Wry>();
        assert_eq!(plugin.name(), "autostart");
    }

    #[test]
    fn windows_tray_state_controls_close_to_tray_and_quit_lifecycle() {
        let state = WindowsTrayState::default();
        // Without an active tray icon, closing must not trap the window.
        assert!(!state.should_hide_on_close());
        assert!(!state.is_hidden_to_tray());

        // Once the tray icon is registered, closing hides to tray.
        state.set_tray_available(true);
        assert!(state.should_hide_on_close());
        state.mark_hidden_to_tray();
        assert!(state.is_hidden_to_tray());

        // Restoring clears hidden-to-tray while keeping close-to-tray active.
        state.mark_restored();
        assert!(!state.is_hidden_to_tray());
        assert!(state.should_hide_on_close());

        // Explicit quit from the tray disables close-to-tray interception.
        state.mark_hidden_to_tray();
        state.mark_quitting();
        assert!(!state.is_hidden_to_tray());
        assert!(!state.should_hide_on_close());
    }

    #[test]
    fn launched_from_autostart_detects_flag_only_in_arguments() {
        assert!(!launched_from_autostart(&[]));
        assert!(!launched_from_autostart(&["--autostart".to_string()]));
        assert!(!launched_from_autostart(&[
            "pi-n.exe".to_string(),
            "--other".to_string()
        ]));
        assert!(launched_from_autostart(&[
            "pi-n.exe".to_string(),
            "--autostart".to_string()
        ]));
    }

    #[test]
    fn tray_labels_follow_windows_primary_language() {
        // Simplified Chinese (0x0804) & Traditional Chinese (0x0404)
        assert_eq!(
            tray_labels_for_windows_lang_id(0x0804),
            ("显示 Pi^n", "退出 Pi^n")
        );
        assert_eq!(
            tray_labels_for_windows_lang_id(0x0404),
            ("显示 Pi^n", "退出 Pi^n")
        );
        // English US (0x0409) & Japanese (0x0411)
        assert_eq!(
            tray_labels_for_windows_lang_id(0x0409),
            ("Show Pi^n", "Quit Pi^n")
        );
        assert_eq!(
            tray_labels_for_windows_lang_id(0x0411),
            ("Show Pi^n", "Quit Pi^n")
        );
    }
}
