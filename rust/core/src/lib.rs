pub mod applog;
pub mod autostart;
pub mod clip;
pub mod fs;
pub mod helper_ws;
pub mod input;
pub mod pres;
pub mod quic;
pub mod rpc;

pub use clip::{Clipboard, MemoryClipboard};
pub use fs::FileService;
pub use input::{Injector, MonitorRect, RecorderInjector};
pub use rpc::{is_fs_op, needs_ui, RpcCore, UiHost};

#[cfg(windows)]
pub use input::WindowsInjector;

#[cfg(test)]
mod tests;
