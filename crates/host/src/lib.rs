//! Host primitives shared by the desktop shell and the standalone server.
pub mod codec;
pub mod keep_awake;
pub mod paths;
pub mod runtime_lock;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod terminal;
