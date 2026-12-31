//! Presentation remote — пульт презентации.
//! Независимо от input.arm: свой белый список клавиш, свой consent (pres_ask).
//! Бэкенды: PowerPointCom (COM IDispatch, поток STA), Keys (SendInput в фокусное
//! окно — работает с PowerPoint, полноэкранными PDF, Google Slides), Fake (тесты).

use crate::rpc::EventBus;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// Допустимые действия пульта. Всё остальное — ошибка (никогда не SendInput).
pub const PRES_KEYS: [&str; 9] = [
    "next", "prev", "first", "last", "start", "start_here", "end", "black", "white",
];

pub fn valid_key(k: &str) -> bool {
    PRES_KEYS.contains(&k)
}

#[derive(Clone, Default)]
pub struct PresState {
    pub app: String,
    pub slide: i64,
    pub total: i64,
    pub title: String,
    pub notes: String,
    pub cur: Option<String>,   // base64 PNG текущего слайда
    pub next: Option<String>,  // base64 PNG следующего
}

impl PresState {
    pub fn to_json(&self) -> Value {
        json!({
            "app": self.app, "slide": self.slide, "total": self.total,
            "title": self.title, "notes": self.notes,
            "cur": self.cur, "next": self.next,
        })
    }
    fn key(&self) -> (String, i64, i64, String, String) {
        (
            self.app.clone(),
            self.slide,
            self.total,
            self.title.clone(),
            self.notes.clone(),
        )
    }
}

pub trait PresBackend: Send + Sync {
    fn name(&self) -> &'static str;
    /// Нажать действие из PRES_KEYS.
    fn key(&self, k: &str) -> Result<(), String>;
    /// Текущее состояние показа; нет показа — ошибка.
    fn state(&self) -> Result<PresState, String>;
    /// Монитор показа (если известен) — для оверлея указки.
    fn monitor(&self) -> Option<i64> {
        None
    }
}

// ---------------------------------------------------------------------------
// Keys — SendInput в фокусное окно (любое приложение показа)
// ---------------------------------------------------------------------------

#[cfg(windows)]
mod keys_map {
    // vk-коды: Right/Left/Home/End/Esc/F5/B/W + Shift
    pub fn key_vks(k: &str) -> Option<Vec<(u16, bool)>> {
        let seq: Vec<(u16, bool)> = match k {
            "next" => vec![(0x27, true), (0x27, false)],          // Right
            "prev" => vec![(0x25, true), (0x25, false)],          // Left
            "first" => vec![(0x24, true), (0x24, false)],         // Home
            "last" => vec![(0x23, true), (0x23, false)],          // End
            "start" => vec![(0x74, true), (0x74, false)],         // F5
            "start_here" => vec![
                (0x10, true), (0x74, true), (0x74, false), (0x10, false),
            ], // Shift+F5
            "end" => vec![(0x1B, true), (0x1B, false)],           // Esc
            "black" => vec![(0x42, true), (0x42, false)],         // B
            "white" => vec![(0x57, true), (0x57, false)],         // W
            _ => return None,
        };
        Some(seq)
    }
}

#[cfg(not(windows))]
mod keys_map {
    pub fn key_vks(_k: &str) -> Option<Vec<(u16, bool)>> {
        None
    }
}

/// Отправить действие как нажатия клавиш в фокусное окно (Windows SendInput).
pub fn keys_send(k: &str) -> Result<(), String> {
    let seq = keys_map::key_vks(k).ok_or_else(|| format!("bad key {}", k))?;
    #[cfg(windows)]
    {
        let mons = crate::input::win::monitors();
        for (vk, down) in seq {
            crate::input::win::send_input(
                &mons,
                -1,
                &json!({"kind": "key", "vk": vk, "down": down}),
            )?;
        }
    }
    #[cfg(not(windows))]
    let _ = seq;
    Ok(())
}

pub struct KeysBackend;
impl PresBackend for KeysBackend {
    fn name(&self) -> &'static str {
        "keys"
    }
    fn key(&self, k: &str) -> Result<(), String> {
        keys_send(k)
    }
    fn state(&self) -> Result<PresState, String> {
        // универсальный бэкенд — номер слайда неизвестен
        Ok(PresState {
            app: "keys".into(),
            ..Default::default()
        })
    }
}

// ---------------------------------------------------------------------------
// Fake — для testnode/юнит-тестов: записывает клавиши, отдаёт сценарий слайдов
// ---------------------------------------------------------------------------

pub struct FakeBackend {
    pub pressed: Mutex<Vec<String>>,
    pub st: Mutex<PresState>,
    pub slides: Mutex<HashMap<i64, String>>, // index -> base64 "png" (любой текст)
    pub fail: Mutex<bool>,                   // имитация ошибки бэкенда
}

impl FakeBackend {
    pub fn new() -> Self {
        FakeBackend {
            pressed: Mutex::new(Vec::new()),
            st: Mutex::new(PresState {
                app: "fake".into(),
                slide: 1,
                total: 3,
                title: "Демо".into(),
                notes: "заметки к слайду 1".into(),
                ..Default::default()
            }),
            slides: Mutex::new(HashMap::new()),
            fail: Mutex::new(false),
        }
    }
    pub fn set_slide(&self, slide: i64, notes: &str) {
        let mut s = self.st.lock().unwrap();
        s.slide = slide;
        s.notes = notes.to_string();
    }
    pub fn set_thumb(&self, idx: i64, b64: &str) {
        self.slides.lock().unwrap().insert(idx, b64.into());
    }
    pub fn keys(&self) -> Vec<String> {
        self.pressed.lock().unwrap().clone()
    }
}

impl PresBackend for FakeBackend {
    fn name(&self) -> &'static str {
        "fake"
    }
    fn key(&self, k: &str) -> Result<(), String> {
        if *self.fail.lock().unwrap() {
            return Err("fake error".into());
        }
        self.pressed.lock().unwrap().push(k.into());
        Ok(())
    }
    fn state(&self) -> Result<PresState, String> {
        if *self.fail.lock().unwrap() {
            return Err("fake error".into());
        }
        let mut s = self.st.lock().unwrap().clone();
        let th = self.slides.lock().unwrap();
        s.cur = th.get(&s.slide).cloned();
        s.next = th.get(&(s.slide + 1)).cloned();
        Ok(s)
    }
}

// ---------------------------------------------------------------------------
// PresCore — состояние armed + опрос состояния показа
// ---------------------------------------------------------------------------

pub struct PresCore {
    armed: AtomicBool,
    pub nick: Mutex<String>,
    backend: Mutex<Option<Arc<dyn PresBackend>>>,
    forced: Mutex<Option<Arc<dyn PresBackend>>>, // test override (Fake)
    events: EventBus,
    monitor: Mutex<i64>,
    last_key: Mutex<(String, i64, i64, String, String)>,
    polling: AtomicBool,
}

impl PresCore {
    pub fn new(events: EventBus) -> Self {
        PresCore {
            armed: AtomicBool::new(false),
            nick: Mutex::new(String::new()),
            backend: Mutex::new(None),
            forced: Mutex::new(None),
            events,
            monitor: Mutex::new(-1),
            last_key: Mutex::new(Default::default()),
            polling: AtomicBool::new(false),
        }
    }

    /// Тестовый бэкенд (testnode): принудительно использовать его при arm.
    pub fn set_fake(&self, b: Arc<dyn PresBackend>) {
        *self.forced.lock().unwrap() = Some(b);
    }
    /// Текущий forced-бэкенд (для test.* опов testnode).
    pub fn fake(&self) -> Option<Arc<dyn PresBackend>> {
        self.forced.lock().unwrap().clone()
    }

    pub fn armed(&self) -> bool {
        self.armed.load(Ordering::SeqCst)
    }

    fn pick_backend(&self) -> Arc<dyn PresBackend> {
        if let Some(b) = self.forced.lock().unwrap().clone() {
            return b;
        }
        #[cfg(windows)]
        if let Some(b) = ppt::PowerPointBackend::try_new() {
            return b;
        }
        Arc::new(KeysBackend)
    }

    pub fn arm(self: &Arc<Self>, nick: &str) {
        *self.nick.lock().unwrap() = nick.to_string();
        let b = self.pick_backend();
        *self.backend.lock().unwrap() = Some(b.clone());
        self.armed.store(true, Ordering::SeqCst);
        self.start_poll(Arc::downgrade(self));
        self.events.emit("pres-armed", json!({"nick": nick, "backend": b.name()}));
    }

    pub fn disarm(&self, reason: &str) {
        if !self.armed.swap(false, Ordering::SeqCst) {
            return;
        }
        *self.backend.lock().unwrap() = None;
        self.events.emit("pres-disarmed", json!({"reason": reason}));
    }

    pub fn key(&self, k: &str) -> Result<(), String> {
        if !valid_key(k) {
            return Err(format!("unknown pres key: {}", k));
        }
        if !self.armed() {
            return Err("not armed".into());
        }
        let g = self.backend.lock().unwrap();
        let b = g.as_ref().ok_or("no backend")?;
        match b.key(k) {
            Ok(()) => Ok(()),
            Err(e) => {
                // бэкенд упал (COM и т.п.) — добиваем клавишей напрямую
                match keys_send(k) {
                    Ok(()) => Ok(()),
                    Err(e2) => Err(format!("{}; fallback: {}", e, e2)),
                }
            }
        }
    }

    pub fn state(&self) -> Value {
        let g = self.backend.lock().unwrap();
        let mut st = g
            .as_ref()
            .and_then(|b| b.state().ok())
            .unwrap_or_default()
            .to_json();
        st["armed"] = json!(self.armed());
        st["backend"] = json!(g.as_ref().map(|b| b.name()).unwrap_or("none"));
        st["monitor"] = json!(self.monitor());
        st
    }

    pub fn set_monitor(&self, i: i64) {
        *self.monitor.lock().unwrap() = i;
        self.events.emit("pres-monitor", json!({"monitor": i}));
    }
    pub fn monitor(&self) -> i64 {
        *self.monitor.lock().unwrap()
    }

    /// Кадр указки от пульта -> native-ev 'pres-pointer' (оверлей в Tauri).
    pub fn pointer(&self, m: &Value) {
        if !self.armed() {
            return;
        }
        let mut d = m.clone();
        d["monitor"] = json!(self.monitor());
        self.events.emit("pres-pointer", d);
    }

    fn start_poll(&self, weak: std::sync::Weak<PresCore>) {
        if self.polling.swap(true, Ordering::SeqCst) {
            return;
        }
        std::thread::spawn(move || {
            loop {
                std::thread::sleep(std::time::Duration::from_millis(500));
                let core = match weak.upgrade() {
                    Some(c) => c,
                    None => break,
                };
                if !core.armed() {
                    continue;
                }
                // экстренная остановка: Ctrl+Alt+End (тот же жест, что и у input)
                #[cfg(windows)]
                if crate::input::win::ctrl_alt_end_down() {
                    core.disarm("Ctrl+Alt+End");
                    continue;
                }
                let st = {
                    let g = core.backend.lock().unwrap();
                    g.as_ref().and_then(|b| b.state().ok())
                };
                if let Some(st) = st {
                    let k = st.key();
                    let mut last = core.last_key.lock().unwrap();
                    if *last != k {
                        *last = k;
                        drop(last);
                        core.events.emit("pres-state", st.to_json());
                    }
                }
            }
        });
    }
}

// ---------------------------------------------------------------------------
// Windows: поздние COM-вызовы PowerPoint через IDispatch (поток STA)
// ---------------------------------------------------------------------------

#[cfg(windows)]
#[path = "pres_ppt.rs"]
pub mod ppt;

// ---------------------------------------------------------------------------
// тесты
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_whitelist() {
        for k in PRES_KEYS {
            assert!(valid_key(k), "{k}");
        }
        for k in ["alt+f4", "win", "delete", "ctrl+alt+del", "", "NEXT", "next ", "x"] {
            assert!(!valid_key(k), "{k}");
        }
    }

    #[test]
    fn keys_mapping() {
        assert_eq!(
            keys_map::key_vks("next"),
            Some(vec![(0x27, true), (0x27, false)])
        );
        assert_eq!(
            keys_map::key_vks("end"),
            Some(vec![(0x1B, true), (0x1B, false)])
        );
        assert_eq!(keys_map::key_vks("start_here").unwrap().len(), 4);
        assert_eq!(keys_map::key_vks("black").unwrap()[0].0, 0x42);
        assert_eq!(keys_map::key_vks("white").unwrap()[0].0, 0x57);
        assert!(keys_map::key_vks("alt+f4").is_none());
    }

    #[test]
    fn fake_backend() {
        let b = FakeBackend::new();
        assert_eq!(b.name(), "fake");
        b.key("next").unwrap();
        b.key("prev").unwrap();
        b.key("black").unwrap();
        assert_eq!(b.keys(), vec!["next", "prev", "black"]);
        b.set_slide(2, "заметки 2");
        b.set_thumb(2, "aGk=");
        let st = b.state().unwrap();
        assert_eq!(st.slide, 2);
        assert_eq!(st.notes, "заметки 2");
        assert_eq!(st.cur.as_deref(), Some("aGk="));
        *b.fail.lock().unwrap() = true;
        assert!(b.key("next").is_err());
        assert!(b.state().is_err());
    }

    #[test]
    fn core_whitelist_and_arm() {
        let c = Arc::new(PresCore::new(crate::rpc::EventBus::default()));
        assert!(c.key("next").is_err()); // не armed
        c.set_fake(Arc::new(FakeBackend::new()));
        c.arm("тест");
        assert!(c.armed());
        c.key("next").unwrap();
        assert!(c.key("alt+f4").is_err()); // белый список — на core уровне
        c.disarm("t");
        assert!(!c.armed());
        assert!(c.key("next").is_err());
    }
}
