//! RPC dispatcher — port of desktop/RpcCore.cs.
//! Protocol: {id, op, args} -> {id, ok, result|error}.
//! Shapes match the C# bridge exactly.

use crate::fs::FileService;
use crate::input::Injector;
use serde_json::{json, Value};
use std::sync::Arc;
use std::sync::Mutex;

/// native-ev канал: хосты подписываются (helper broadcast / tauri emit).
#[derive(Clone, Default)]
pub struct EventBus(Arc<Mutex<Vec<Arc<dyn Fn(&str, Value) + Send + Sync>>>>);
impl EventBus {
    pub fn subscribe<F: Fn(&str, Value) + Send + Sync + 'static>(&self, f: F) {
        self.0.lock().unwrap().push(Arc::new(f));
    }
    pub fn emit(&self, ev: &str, data: Value) {
        for f in self.0.lock().unwrap().iter() {
            f(ev, data.clone());
        }
    }
}

/// UI-side operations the host provides (host marshals to its UI thread).
pub trait UiHost: Send + Sync {
    fn clipboard_set(&self, kind: &str, data: &str) -> Result<(), String>;
    fn clipboard_get(&self) -> Value; // {kind:"text"|"image"|"none", data}
    fn pick_folder(&self) -> Option<String>;
    fn arm_ask(&self) -> bool;
    /// Consent пульта презентации (отдельный от input.arm):
    /// «только листание слайдов и указка». По умолчанию — arm_ask.
    fn pres_ask(&self, _nick: &str) -> bool {
        self.arm_ask()
    }
}

pub struct RpcCore {
    pub fs: Arc<FileService>,
    pub quic: Arc<crate::quic::QuicCore>,
    pub events: EventBus,
    pub ui: Arc<dyn UiHost>,
    pub input: Arc<dyn Injector>,
    /// true on helper/testnode builds (ping.helper / app.flavor)
    pub helper: std::sync::atomic::AtomicBool,
    /// autostart runner; tests replace to avoid real schtasks.
    autostart: Mutex<Option<Box<dyn Fn(&str, &Value) -> Result<Value, String> + Send + Sync>>>,
    /// optional hook consulted before the built-in table; return Some to
    /// consume the op (testnode's test.* ops).
    pre_dispatch: Mutex<Option<Box<dyn Fn(&str, &Value) -> Option<Result<Value, String>> + Send + Sync>>>,
    /// Android: вызов Kotlin-плагина хранилища (Tauri PluginHandle на устройстве;
    /// в тестах — заглушка). Аргумент — имя команды плагина.
    android_storage: Mutex<Option<Box<dyn Fn(&str) -> Result<Value, String> + Send + Sync>>>,
    /// Android: системный плагин (keepalive foreground service, battery, volkeys).
    /// Аргументы — имя команды плагина и её аргументы.
    android_system:
        Mutex<Option<Box<dyn Fn(&str, &Value) -> Result<Value, String> + Send + Sync>>>,
    /// Android: плагин зеркала (захват экрана + управление телефоном).
    android_mirror:
        Mutex<Option<Box<dyn Fn(&str, &Value) -> Result<Value, String> + Send + Sync>>>,
    /// Пульт презентации (stage 2).
    pub pres: Arc<crate::pres::PresCore>,
}

pub fn is_fs_op(op: &str) -> bool {
    op.starts_with("fs.") && op != "fs.pickFolder"
}

/// ops the C# bridge ran on the UI thread
pub fn needs_ui(op: &str) -> bool {
    matches!(
        op,
        "fs.pickFolder" | "input.arm" | "clip.set" | "clip.get" | "input.monitors" | "input.monitor" | "pres.arm"
    )
}

impl RpcCore {
    pub fn new(ui: Arc<dyn UiHost>, input: Arc<dyn Injector>, _exe_path: String) -> Self {
        let events = EventBus::default();
        RpcCore {
            fs: Arc::new(FileService::new()),
            quic: Arc::new(crate::quic::QuicCore::new()),
            pres: Arc::new(crate::pres::PresCore::new(events.clone())),
            events,
            ui,
            input,
            helper: std::sync::atomic::AtomicBool::new(false),
            autostart: Mutex::new(None),
            pre_dispatch: Mutex::new(None),
            android_storage: Mutex::new(None),
            android_system: Mutex::new(None),
            android_mirror: Mutex::new(None),
        }
    }

    pub fn set_rt(&self, rt: tokio::runtime::Handle) {
        self.quic.set_rt(rt);
    }

    pub fn set_helper(&self, v: bool) {
        self.helper.store(v, std::sync::atomic::Ordering::SeqCst);
    }

    pub fn set_autostart_fn<F: Fn(&str, &Value) -> Result<Value, String> + Send + Sync + 'static>(
        &self,
        f: F,
    ) {
        *self.autostart.lock().unwrap() = Some(Box::new(f));
    }

    pub fn set_pre_dispatch<
        F: Fn(&str, &Value) -> Option<Result<Value, String>> + Send + Sync + 'static,
    >(
        &self,
        f: F,
    ) {
        *self.pre_dispatch.lock().unwrap() = Some(Box::new(f));
    }

    pub fn set_android_storage_fn<F: Fn(&str) -> Result<Value, String> + Send + Sync + 'static>(
        &self,
        f: F,
    ) {
        *self.android_storage.lock().unwrap() = Some(Box::new(f));
    }

    pub fn set_android_system_fn<
        F: Fn(&str, &Value) -> Result<Value, String> + Send + Sync + 'static,
    >(
        &self,
        f: F,
    ) {
        *self.android_system.lock().unwrap() = Some(Box::new(f));
    }

    pub fn set_android_mirror_fn<
        F: Fn(&str, &Value) -> Result<Value, String> + Send + Sync + 'static,
    >(
        &self,
        f: F,
    ) {
        *self.android_mirror.lock().unwrap() = Some(Box::new(f));
    }

    /// общий хелпер для android.* ops: имя op -> имя команды плагина (camelCase)
    fn call_mirror_plugin(&self, cmd: &str, args: &Value) -> Result<Value, String> {
        let g = self.android_mirror.lock().unwrap();
        let f = g.as_ref().ok_or("mirror plugin unavailable")?;
        f(cmd, args)
    }

    pub fn dispatch(&self, op: &str, args: &Value) -> Result<Value, String> {
        if let Some(h) = self.pre_dispatch.lock().unwrap().as_ref() {
            if let Some(r) = h(op, args) {
                return r;
            }
        }
        if op.starts_with("quic.") {
            return self.quic.dispatch(&self.fs, &self.events, op, args);
        }
        if op.starts_with("fs.") {
            if op == "fs.pickFolder" {
                return Ok(json!({"path": self.ui.pick_folder()}));
            }
            return self.fs.handle(op, args);
        }
        match op {
            "ping" => Ok(json!({
                "ok": true, "app": "aConnector", "version": 3,
                "helper": self.helper.load(std::sync::atomic::Ordering::SeqCst),
            })),
            "input.arm" => {
                let ok = self.ui.arm_ask();
                if ok {
                    self.input.arm();
                }
                Ok(json!({"ok": ok}))
            }
            "input.disarm" => {
                self.input.disarm("op");
                Ok(json!({"ok": true}))
            }
            "input.armed" => Ok(json!({"armed": self.input.armed()})),
            "input.send" => {
                // C# Inject: silently ignores unknown/not-armed
                let _ = self.input.inject(args);
                Ok(json!({"ok": true}))
            }
            "input.monitors" => Ok(self.input.monitors()),
            "input.monitor" => self
                .input
                .set_monitor(args["index"].as_i64().unwrap_or(0))
                .map(|_| json!({"ok": true})),
            "clip.set" => {
                let kind = args["kind"].as_str().unwrap_or("text");
                let data = args["data"].as_str().unwrap_or("");
                self.ui.clipboard_set(kind, data).map(|_| json!({"ok": true}))
            }
            "clip.get" => Ok(self.ui.clipboard_get()),
            "app.log" => {
                crate::applog::log(&format!("[JS] {}", args["msg"].as_str().unwrap_or("")));
                Ok(json!({"ok": true}))
            }
            "app.logfile" => Ok(json!({"path": crate::applog::log_path().to_string_lossy()})),
            "app.autostart.get" | "app.autostart.set" => {
                let g = self.autostart.lock().unwrap();
                if let Some(f) = g.as_ref() {
                    f(op, args)
                } else {
                    let exe = std::env::current_exe()
                        .map(|p| p.to_string_lossy().to_string())
                        .unwrap_or_else(|_| "aConnector.exe".into());
                    match op {
                        "app.autostart.get" => crate::autostart::autostart(&exe, op, args),
                        _ => {
                            crate::autostart::autostart(&exe, op, args)?;
                            crate::autostart::autostart(&exe, "app.autostart.get", args)
                        }
                    }
                }
            }
            "app.flavor" => Ok(json!({
                "helper": self.helper.load(std::sync::atomic::Ordering::SeqCst),
            })),
            "app.platform" => Ok(json!({"platform": self.fs.platform().name()})),
            "android.storage.status" => {
                // на устройстве точнее спросить плагин (isExternalStorageManager);
                // fallback — проба read_dir по storage root
                let granted = self
                    .android_storage
                    .lock()
                    .unwrap()
                    .as_ref()
                    .and_then(|f| f("hasAllFilesAccess").ok())
                    .and_then(|v| v["granted"].as_bool())
                    .unwrap_or_else(|| self.fs.storage_access());
                Ok(json!({
                    "platform": self.fs.platform().name(),
                    "root": self.fs.storage_root(),
                    "granted": granted,
                }))
            }
            "android.storage.request" => {
                if self.fs.platform() != crate::fs::Platform::Android {
                    return Err("not android".into());
                }
                let g = self.android_storage.lock().unwrap();
                let f = g.as_ref().ok_or("storage plugin unavailable")?;
                let r = f("requestAllFilesAccess")?;
                Ok(json!({"ok": true, "result": r}))
            }
            "android.keepalive.set" => {
                let on = args["on"].as_bool().unwrap_or(false);
                let g = self.android_system.lock().unwrap();
                match g.as_ref() {
                    Some(f) => {
                        f("keepaliveSet", &json!({"on": on}))?;
                        Ok(json!({"ok": true, "on": on}))
                    }
                    None => Ok(json!({"ok": false, "on": false})),
                }
            }
            "android.keepalive.status" => {
                let g = self.android_system.lock().unwrap();
                let on = g
                    .as_ref()
                    .and_then(|f| f("keepaliveStatus", &json!({})).ok())
                    .and_then(|v| v["on"].as_bool())
                    .unwrap_or(false);
                Ok(json!({"platform": self.fs.platform().name(), "on": on}))
            }
            "android.battery.status" => {
                let g = self.android_system.lock().unwrap();
                let ignoring = g
                    .as_ref()
                    .and_then(|f| f("batteryStatus", &json!({})).ok())
                    .and_then(|v| v["ignoring"].as_bool())
                    .unwrap_or(false);
                Ok(json!({"platform": self.fs.platform().name(), "ignoring": ignoring}))
            }
            "android.battery.request" => {
                if self.fs.platform() != crate::fs::Platform::Android {
                    return Err("not android".into());
                }
                let g = self.android_system.lock().unwrap();
                let f = g.as_ref().ok_or("system plugin unavailable")?;
                let r = f("batteryRequest", &json!({}))?;
                Ok(json!({"ok": true, "result": r}))
            }
            // кнопки громкости -> 'android-key' канал (пульт презентации на телефоне)
            "android.volkeys.set" => {
                let on = args["on"].as_bool().unwrap_or(false);
                let g = self.android_system.lock().unwrap();
                match g.as_ref() {
                    Some(f) => {
                        f("volkeysSet", &json!({"on": on}))?;
                        Ok(json!({"ok": true, "on": on}))
                    }
                    None => Ok(json!({"ok": false, "on": false})),
                }
            }
            // ---------- зеркало телефона (scrcpy-like) ----------
            "android.mirror.start" => self.call_mirror_plugin("mirrorStart", args),
            "android.mirror.stop" => self.call_mirror_plugin("mirrorStop", &json!({})),
            "android.mirror.status" => self.call_mirror_plugin("mirrorStatus", &json!({})),
            "android.mirror.key" => self.call_mirror_plugin("mirrorKey", &json!({})),
            "android.mirror.quality" => self.call_mirror_plugin("mirrorSetQuality", args),
            "android.ctl.status" => self.call_mirror_plugin("ctlStatus", &json!({})),
            "android.ctl.openSettings" => self.call_mirror_plugin("ctlOpenSettings", &json!({})),
            "android.ctl.arm" => self.call_mirror_plugin("ctlArm", args),
            "android.ctl.disarm" => self.call_mirror_plugin("ctlArm", &json!({"on": false})),
            "android.ctl" => self.call_mirror_plugin("ctl", args),
            // ---------- пульт презентации ----------
            "pres.arm" => {
                let nick = args["nick"].as_str().unwrap_or("Удалённый пользователь");
                let ok = self.ui.pres_ask(nick);
                if ok {
                    self.pres.arm(nick);
                }
                Ok(json!({"ok": ok}))
            }
            "pres.disarm" => {
                self.pres.disarm("op");
                Ok(json!({"ok": true}))
            }
            "pres.armed" => Ok(json!({"armed": self.pres.armed()})),
            "pres.key" => {
                let k = args["k"].as_str().unwrap_or("");
                self.pres.key(k).map(|_| json!({"ok": true}))
            }
            "pres.state" => Ok(self.pres.state()),
            "pres.pointer" => {
                self.pres.pointer(args);
                Ok(json!({"ok": true}))
            }
            "pres.monitor" => {
                self.pres.set_monitor(args["index"].as_i64().unwrap_or(0));
                Ok(json!({"ok": true}))
            }
            _ => Err(format!("unknown op: {}", op)),
        }
    }

    /// Handle a raw JSON request; produces the raw JSON response ("" on unparseable).
    pub fn handle_json(&self, request: &str) -> String {
        let req: Value = match serde_json::from_str(request) {
            Ok(v) => v,
            Err(_) => return String::new(),
        };
        let id = req["id"].clone();
        let op = req["op"].as_str().unwrap_or("");
        let args = req.get("args").cloned().unwrap_or(json!({}));
        match self.dispatch(op, &args) {
            Ok(result) => json!({"id": id, "ok": true, "result": result}).to_string(),
            Err(error) => json!({"id": id, "ok": false, "error": error}).to_string(),
        }
    }
}
