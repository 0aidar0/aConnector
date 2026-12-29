//! aConnectorHelper — tray-only helper hosting the helper WS server on
//! 127.0.0.1:47800. No webview. Tray menu: approved origins (click revokes)
//! and Выход. Origin approval uses a topmost native Yes/No dialog; denials
//! and approvals handled by aconn_core::helper_ws::HelperServer.

use aconn_core::applog;
use aconn_core::clip::{Clipboard, WindowsClipboard};
use aconn_core::helper_ws::HelperServer;
use aconn_core::input::{win, WindowsInjector};
use aconn_core::rpc::{RpcCore, UiHost};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

struct HelperUi {
    clip: Arc<WindowsClipboard>,
}
impl UiHost for HelperUi {
    fn clipboard_set(&self, k: &str, d: &str) -> Result<(), String> {
        self.clip.set(k, d)
    }
    fn clipboard_get(&self) -> Value {
        self.clip.get()
    }
    fn pick_folder(&self) -> Option<String> {
        rfd::FileDialog::new()
            .set_title("aConnector — выбор папки")
            .pick_folder()
            .map(|p| p.to_string_lossy().to_string())
    }
    fn arm_ask(&self) -> bool {
        win::arm_prompt()
    }
}

static SRV: Mutex<Option<Arc<HelperServer>>> = Mutex::new(None);

mod tray {
    use super::*;
    use windows::core::w;
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM};
    use windows::Win32::UI::Shell::{
        Shell_NotifyIconW, NIF_ICON, NIF_MESSAGE, NIF_TIP, NIM_ADD, NIM_DELETE, NOTIFYICONDATAW,
    };
    use windows::Win32::UI::WindowsAndMessaging::*;

    pub const WM_TRAY: u32 = WM_APP + 1;

    unsafe extern "system" fn wndproc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            m if m == WM_TRAY => {
                let ev = (lparam.0 & 0xFFFF) as u32;
                if ev == WM_RBUTTONUP || ev == WM_LBUTTONUP {
                    show_menu(hwnd);
                }
                LRESULT(0)
            }
            WM_COMMAND => {
                let id = (wparam.0 & 0xFFFF) as usize;
                if id == 1 {
                    std::process::exit(0);
                } else if id >= 1000 {
                    // revoke origin by index
                    if let Some(srv) = SRV.lock().unwrap().as_ref() {
                        let list = srv.approved_list();
                        if let Some(o) = list.get(id - 1000) {
                            srv.revoke(o);
                            applog::log(&format!("origin revoked: {}", o));
                        }
                    }
                }
                LRESULT(0)
            }
            WM_DESTROY => {
                remove_icon(hwnd);
                PostQuitMessage(0);
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    unsafe fn show_menu(hwnd: HWND) {
        let menu = CreatePopupMenu().unwrap();
        let mut i = 0usize;
        if let Some(srv) = SRV.lock().unwrap().as_ref() {
            for o in srv.approved_list() {
                let text = format!("Отозвать: {}\0", o);
                let wide: Vec<u16> = text.encode_utf16().collect();
                let _ = AppendMenuW(menu, MF_STRING, 1000 + i, windows::core::PCWSTR(wide.as_ptr()));
                i += 1;
            }
        }
        if i > 0 {
            let _ = AppendMenuW(menu, MF_SEPARATOR, 0, windows::core::PCWSTR::null());
        }
        let _ = AppendMenuW(menu, MF_STRING, 1, w!("Выход"));
        let mut pt = POINT::default();
        let _ = GetCursorPos(&mut pt);
        let _ = SetForegroundWindow(hwnd);
        let _ = TrackPopupMenu(
            menu,
            TPM_LEFTALIGN | TPM_BOTTOMALIGN,
            pt.x,
            pt.y,
            0,
            hwnd,
            None,
        );
        let _ = DestroyMenu(menu);
    }

    fn add_icon(hwnd: HWND) {
        unsafe {
            let mut n = NOTIFYICONDATAW::default();
            n.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
            n.hWnd = hwnd;
            n.uID = 1;
            n.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
            n.uCallbackMessage = WM_TRAY;
            n.hIcon = LoadIconW(None, IDI_APPLICATION).unwrap_or_default();
            let tip = "aConnector помощник\0";
            let w: Vec<u16> = tip.encode_utf16().collect();
            n.szTip[..w.len()].copy_from_slice(&w);
            let _ = Shell_NotifyIconW(NIM_ADD, &n);
        }
    }

    fn remove_icon(hwnd: HWND) {
        unsafe {
            let mut n = NOTIFYICONDATAW::default();
            n.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
            n.hWnd = hwnd;
            n.uID = 1;
            let _ = Shell_NotifyIconW(NIM_DELETE, &n);
        }
    }

    /// Create hidden window + tray icon, run the message loop (blocks).
    pub fn run() {
        unsafe {
            let class = w!("aConnectorHelperWnd");
            let wc = WNDCLASSW {
                lpfnWndProc: Some(wndproc),
                lpszClassName: class,
                ..Default::default()
            };
            RegisterClassW(&wc);
            let hwnd = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                class,
                w!("aConnectorHelper"),
                WINDOW_STYLE(0),
                0,
                0,
                0,
                0,
                HWND_MESSAGE,
                None,
                None,
                None,
            )
            .unwrap();
            add_icon(hwnd);
            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).into() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
    }
}

fn main() {
    applog::log("aConnectorHelper starting");

    let clip = Arc::new(WindowsClipboard::new());
    let inj = Arc::new(WindowsInjector::new());
    let ui = Arc::new(HelperUi { clip: clip.clone() });
    let exe = std::env::current_exe()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| "aConnectorHelper.exe".into());
    let core = Arc::new(RpcCore::new(ui, inj.clone(), exe));
    core.set_helper(true);

    let srv = HelperServer::new(
        core.clone(),
        Some(applog::appdata_dir().join("helper.json")),
        Arc::new(|origin: &str| {
            win::yes_no(
                "aConnector — помощник",
                &format!(
                    "Сайт {} хочет использовать помощника aConnector (доступ к файлам/управлению/буферу только с вашего разрешения). Разрешить?",
                    origin
                ),
            )
        }),
    );
    *SRV.lock().unwrap() = Some(srv.clone());
    {
        let srv2 = srv.clone();
        core.events.subscribe(move |ev, data| srv2.broadcast(ev, data));
    }

    // background tokio runtime: ws server + watchers + quic
    let rt = tokio::runtime::Runtime::new().unwrap();
    core.set_rt(rt.handle().clone());
    std::thread::spawn(move || {
        rt.block_on(async move {
            let srv = srv.clone();
            tokio::spawn(async move {
                if let Err(e) = srv.serve(47800).await {
                    applog::log(&format!("helper ws: {}", e));
                }
            });
            std::future::pending::<()>().await;
        });
    });

    // clipboard watcher -> broadcast 'clip'
    let stop = Arc::new(AtomicBool::new(false));
    {
        let srv = SRV.lock().unwrap().clone().unwrap();
        let c = clip.clone();
        aconn_core::clip::start_watcher(
            c,
            move |content| srv.broadcast("clip", content),
            stop.clone(),
        );
    }
    {
        let srv = SRV.lock().unwrap().clone().unwrap();
        inj.on_disarm(move |reason| {
            srv.broadcast("disarmed", json!({"reason": reason}));
        });
        inj.start_hotkey_poll(stop.clone());
    }

    tray::run(); // blocks until quit
}
