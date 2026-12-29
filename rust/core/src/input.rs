//! Input injector — port of desktop/InputInjector.cs.
//! `Injector` abstracts the sink: Recorder for tests, Windows SendInput in production.

use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

pub trait Injector: Send + Sync {
    fn armed(&self) -> bool;
    fn arm(&self);
    fn disarm(&self, reason: &str);
    fn set_monitor(&self, index: i64) -> Result<(), String>;
    fn monitors(&self) -> Value;
    /// Inject one event (kind: move|mbtn|key|wheel as in InputInjector.Send).
    fn inject(&self, m: &Value) -> Result<(), String>;
}

// ---------------- Recorder (tests) ----------------

pub struct RecorderInjector {
    pub events: Mutex<Vec<Value>>,
    armed: AtomicBool,
    monitor: Mutex<i64>,
}

impl RecorderInjector {
    pub fn new() -> Self {
        RecorderInjector {
            events: Mutex::new(Vec::new()),
            armed: AtomicBool::new(false),
            monitor: Mutex::new(0),
        }
    }
    pub fn log(&self) -> Vec<Value> {
        self.events.lock().unwrap().clone()
    }
}

impl Injector for RecorderInjector {
    fn armed(&self) -> bool {
        self.armed.load(Ordering::SeqCst)
    }
    fn arm(&self) {
        self.armed.store(true, Ordering::SeqCst);
    }
    fn disarm(&self, _reason: &str) {
        self.armed.store(false, Ordering::SeqCst);
    }
    fn set_monitor(&self, index: i64) -> Result<(), String> {
        *self.monitor.lock().unwrap() = index;
        Ok(())
    }
    fn monitors(&self) -> Value {
        json!([{"index": 0, "x": 0, "y": 0, "w": 1920, "h": 1080, "primary": true}])
    }
    fn inject(&self, m: &Value) -> Result<(), String> {
        if !self.armed() {
            return Ok(()); // C# Inject: silent no-op when disarmed
        }
        self.events.lock().unwrap().push(m.clone());
        Ok(())
    }
}

// ---------------- Null (platforms without injection, e.g. Android) ----------------

/// No-op injector: arm_ask is denied by the UiHost anyway; input.send is a
/// silent no-op like the C# disarmed path.
pub struct NullInjector;
impl Injector for NullInjector {
    fn armed(&self) -> bool {
        false
    }
    fn arm(&self) {}
    fn disarm(&self, _reason: &str) {}
    fn set_monitor(&self, _index: i64) -> Result<(), String> {
        Ok(())
    }
    fn monitors(&self) -> Value {
        json!([])
    }
    fn inject(&self, _m: &Value) -> Result<(), String> {
        Ok(())
    }
}

// ---------------- shared mapping math ----------------

/// Normalized (0..1) point inside a monitor rect -> absolute
/// VIRTUALDESK coordinate in the 0..65535 SendInput space.
pub struct MonitorRect {
    pub index: i64,
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    pub primary: bool,
}

pub fn map_to_absolute(
    mon: &MonitorRect,
    vs: (i32, i32, i32, i32), // vx, vy, vw, vh
    x: f64,
    y: f64,
) -> (i32, i32) {
    let ax = mon.x + (x * mon.w as f64) as i32;
    let ay = mon.y + (y * mon.h as f64) as i32;
    // C#: (px - vb.Left) * 65535 / max(1, vb.Width - 1)
    let nx = ((ax - vs.0) as f64 * 65535.0 / (vs.2 - 1).max(1) as f64).round() as i32;
    let ny = ((ay - vs.1) as f64 * 65535.0 / (vs.3 - 1).max(1) as f64).round() as i32;
    (nx, ny)
}

// ---------------- Windows SendInput ----------------

#[cfg(windows)]
pub struct WindowsInjector {
    armed: AtomicBool,
    monitor: Mutex<i64>,
    on_disarm: Mutex<Option<Box<dyn Fn(&str) + Send + Sync>>>,
}

#[cfg(windows)]
pub mod win {
    use super::*;
    use windows::Win32::Foundation::{BOOL, HWND, LPARAM, POINT, RECT};
    use windows::Win32::Graphics::Gdi::{
        EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFOEXW,
    };
    use windows::Win32::UI::HiDpi::{
        SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };
    use windows::Win32::UI::Input::KeyboardAndMouse::*;
    use windows::Win32::UI::WindowsAndMessaging::*;

    pub fn monitors() -> Vec<MonitorRect> {
        let list = Mutex::new(Vec::new());
        unsafe {
            extern "system" fn cb(
                hmon: HMONITOR,
                _hdc: HDC,
                _rect: *mut RECT,
                lparam: LPARAM,
            ) -> BOOL {
                unsafe {
                let list = &*(lparam.0 as *const Mutex<Vec<MonitorRect>>);
                let mut mi = MONITORINFOEXW::default();
                mi.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
                let _ = GetMonitorInfoW(hmon, &mut mi as *mut _ as *mut _);
                let r = mi.monitorInfo.rcMonitor;
                let idx = list.lock().unwrap().len() as i64;
                list.lock().unwrap().push(MonitorRect {
                    index: idx,
                    x: r.left,
                    y: r.top,
                    w: r.right - r.left,
                    h: r.bottom - r.top,
                    primary: mi.monitorInfo.dwFlags & 1 != 0, // MONITORINFOF_PRIMARY
                });
                BOOL(1)
                }
            }
            let _ = EnumDisplayMonitors(
                HDC(std::ptr::null_mut()),
                None,
                Some(cb),
                LPARAM(&list as *const _ as isize),
            );
        }
        list.into_inner().unwrap()
    }

    pub fn virtual_screen() -> (i32, i32, i32, i32) {
        unsafe {
            (
                GetSystemMetrics(SM_XVIRTUALSCREEN),
                GetSystemMetrics(SM_YVIRTUALSCREEN),
                GetSystemMetrics(SM_CXVIRTUALSCREEN),
                GetSystemMetrics(SM_CYVIRTUALSCREEN),
            )
        }
    }

    pub fn dpi_aware() {
        unsafe {
            let _ = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        }
    }

    const MOUSEEVENTF_MOVE_NOCOALESCE_U: u32 = 0x2000;

    fn send(inputs: &mut [INPUT]) {
        unsafe {
            SendInput(inputs, std::mem::size_of::<INPUT>() as i32);
        }
    }

    fn kinp(vk: u16, scan: u32, flags: KEYBD_EVENT_FLAGS) -> INPUT {
        INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(vk),
                    wScan: scan as u16,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        }
    }

    fn minp(dx: i32, dy: i32, data: i32, flags: MOUSE_EVENT_FLAGS) -> INPUT {
        INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx,
                    dy,
                    mouseData: data as u32,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        }
    }

    pub fn send_input(
        mons: &[MonitorRect],
        mon_idx: i64,
        m: &Value,
    ) -> Result<(), String> {
        let mon = mons
            .iter()
            .find(|x| x.index == mon_idx)
            .or_else(|| mons.iter().find(|x| x.primary))
            .or_else(|| mons.first())
            .ok_or("no monitors")?;
        let vs = virtual_screen();
        let kind = m["kind"].as_str().unwrap_or("");
        let _ = (mon, vs); // position args not used by mbtn/wheel/key
        match kind {
            "move" => {
                let (nx, ny) = map_to_absolute(
                    mon,
                    vs,
                    m["x"].as_f64().unwrap_or(0.0),
                    m["y"].as_f64().unwrap_or(0.0),
                );
                let mut inp = [minp(
                    nx,
                    ny,
                    0,
                    MOUSEEVENTF_MOVE
                        | MOUSEEVENTF_ABSOLUTE
                        | MOUSEEVENTF_VIRTUALDESK
                        | MOUSE_EVENT_FLAGS(MOUSEEVENTF_MOVE_NOCOALESCE_U),
                )];
                send(&mut inp);
            }
            "mbtn" => {
                // C#: btn 0/1/2 = L/M/R, down is string "1"/"0", no move event
                let btn = m["btn"].as_i64().unwrap_or(0);
                let down = m["down"].as_str().map(|s| s == "1").unwrap_or_else(|| m["down"].as_bool().unwrap_or(false));
                let flag = match (btn, down) {
                    (0, true) => MOUSEEVENTF_LEFTDOWN,
                    (0, false) => MOUSEEVENTF_LEFTUP,
                    (1, true) => MOUSEEVENTF_MIDDLEDOWN,
                    (1, false) => MOUSEEVENTF_MIDDLEUP,
                    (_, true) => MOUSEEVENTF_RIGHTDOWN,
                    (_, false) => MOUSEEVENTF_RIGHTUP,
                };
                let mut inp = [minp(0, 0, 0, flag)];
                send(&mut inp);
            }
            "wheel" => {
                // C#: dx/dy are raw wheel deltas (mouseData directly), V+H
                let dx = m["dx"].as_f64().unwrap_or(0.0) as i32;
                let dy = m["dy"].as_f64().unwrap_or(0.0) as i32;
                let mut inp = Vec::new();
                if dy != 0 {
                    inp.push(minp(0, 0, dy, MOUSEEVENTF_WHEEL));
                }
                if dx != 0 {
                    inp.push(minp(0, 0, dx, MOUSEEVENTF_HWHEEL));
                }
                if !inp.is_empty() {
                    send(&mut inp);
                }
            }
            "key" => {
                let vk = m["vk"].as_u64().unwrap_or(0) as u16;
                let down = m["down"].as_str().map(|s| s == "1").unwrap_or_else(|| m["down"].as_bool().unwrap_or(true));
                let mut flags = KEYBD_EVENT_FLAGS(0);
                if is_extended(vk) {
                    flags |= KEYEVENTF_EXTENDEDKEY;
                }
                if !down {
                    flags |= KEYEVENTF_KEYUP;
                }
                let mut inp = [kinp(vk, 0, flags)];
                send(&mut inp);
            }
            _ => return Ok(()), // C#: unknown kinds ignored
        }
        Ok(())
    }

    fn is_extended(vk: u16) -> bool {
        // C# ExtKeys set
        matches!(
            vk,
            0x21 | 0x22 | 0x23 | 0x24 | 0x25 | 0x26 | 0x27 | 0x28 | 0x2D | 0x2E
                | 0xA3 | 0xA5 | 0x5B | 0x5C | 0x5D | 0x6F | 0x90 | 0xA6 | 0xA7
        )
    }

    pub fn ctrl_alt_end_down() -> bool {
        unsafe {
            let c = GetAsyncKeyState(0x11) < 0; // VK_CONTROL
            let a = GetAsyncKeyState(0x12) < 0; // VK_MENU
            let e = GetAsyncKeyState(0x23) < 0; // VK_END
            c && a && e
        }
    }

    /// Topmost Russian Yes/No arm prompt. Returns true = Yes.
    pub fn arm_prompt() -> bool {
        yes_no(
            "aConnector — удалённое управление",
            "Удалённый пользователь хочет управлять вашим компьютером (мышь и клавиатура). Разрешить?\n\nCtrl+Alt+End — экстренная остановка в любой момент.",
        )
    }

    /// Topmost Yes/No dialog (Russian buttons via MB_YESNO). true = Yes.
    pub fn yes_no(title: &str, text: &str) -> bool {
        unsafe {
            let r = MessageBoxW(
                HWND(std::ptr::null_mut()),
                &windows::core::HSTRING::from(text),
                &windows::core::HSTRING::from(title),
                MB_YESNO | MB_ICONWARNING | MB_TOPMOST | MB_SETFOREGROUND | MB_DEFBUTTON2,
            );
            r == IDYES
        }
    }

    pub fn foreground_pid() -> u32 {
        unsafe {
            let hwnd = GetForegroundWindow();
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
            pid
        }
    }

    pub fn cursor_pos() -> (i32, i32) {
        unsafe {
            let mut p = POINT::default();
            let _ = GetCursorPos(&mut p);
            (p.x, p.y)
        }
    }
}

#[cfg(windows)]
impl WindowsInjector {
    pub fn new() -> Self {
        win::dpi_aware();
        let inj = WindowsInjector {
            armed: AtomicBool::new(false),
            monitor: Mutex::new(0),
            on_disarm: Mutex::new(None),
        };
        inj
    }

    /// Set callback invoked on disarm (e.g. to emit native event).
    pub fn on_disarm<F: Fn(&str) + Send + Sync + 'static>(&self, f: F) {
        *self.on_disarm.lock().unwrap() = Some(Box::new(f));
    }

    /// Ctrl+Alt+End emergency-stop poller; call once on a thread.
    /// Loops forever while armed; returns when polled disarmed (never returns unless stop flag).
    pub fn start_hotkey_poll(self: &std::sync::Arc<Self>, stop: std::sync::Arc<AtomicBool>) {
        let this = self.clone();
        std::thread::spawn(move || loop {
            if stop.load(Ordering::SeqCst) {
                break;
            }
            if this.armed() && win::ctrl_alt_end_down() {
                this.disarm("hotkey");
            }
            std::thread::sleep(std::time::Duration::from_millis(60));
        });
    }
}

#[cfg(windows)]
impl Injector for WindowsInjector {
    fn armed(&self) -> bool {
        self.armed.load(Ordering::SeqCst)
    }
    fn arm(&self) {
        self.armed.store(true, Ordering::SeqCst);
    }
    fn disarm(&self, reason: &str) {
        self.armed.store(false, Ordering::SeqCst);
        if let Some(cb) = self.on_disarm.lock().unwrap().as_ref() {
            cb(reason);
        }
    }
    fn set_monitor(&self, index: i64) -> Result<(), String> {
        *self.monitor.lock().unwrap() = index;
        Ok(())
    }
    fn monitors(&self) -> Value {
        json!(win::monitors().iter().map(|m| json!({
            "index": m.index, "x": m.x, "y": m.y, "w": m.w, "h": m.h, "primary": m.primary
        })).collect::<Vec<_>>())
    }
    fn inject(&self, m: &Value) -> Result<(), String> {
        if !self.armed() {
            return Ok(());
        }
        let mons = win::monitors();
        let idx = *self.monitor.lock().unwrap();
        win::send_input(&mons, idx, m)
    }
}
