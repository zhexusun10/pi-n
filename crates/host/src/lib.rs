//! Host primitives shared by the desktop shell and the standalone server.
pub mod codec;
pub mod keep_awake;
pub mod paths;
pub mod runtime_lock;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod terminal;

/// Browser and WebView requests must match both the application release
/// and the wire revision. Bump the latter for incompatible changes.
pub fn browser_api_media_type(app_version: &str) -> String {
    format!("application/vnd.pi-n.v5.{app_version}+json")
}
