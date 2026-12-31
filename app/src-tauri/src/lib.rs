//! aConnector — Tauri 2 shell around aconn_core.
//! Single `rpc` command; events emitted as `native-ev` {ev,data}.
//! Windows: tray Открыть/Выход, --autostart starts hidden, close->tray when
//! autostart on, helper WS server (127.0.0.1:47800), Win32 clipboard watcher,
//! SendInput injector. Android: MemoryClipboard + NullInjector, no tray/helper.

use aconn_core::clip::Clipboard;
#[cfg(windows)]
use aconn_core::clip::WindowsClipboard;
#[cfg(not(windows))]
use aconn_core::clip::MemoryClipboard;
#[cfg(windows)]
use aconn_core::helper_ws::HelperServer;
#[cfg(not(windows))]
use aconn_core::input::NullInjector;
#[cfg(windows)]
use aconn_core::input::{win, WindowsInjector};
use aconn_core::rpc::{RpcCore, UiHost};
use aconn_core::applog;
use serde_json::{json, Value};
use std::sync::atomic::AtomicU32;
#[cfg(windows)]
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
#[cfg(windows)]
use tauri::menu::{Menu, MenuItem};
#[cfg(windows)]
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager};
#[cfg(windows)]
use tauri_plugin_dialog::DialogExt;

#[cfg(target_os = "android")]
static STORAGE_PLUGIN: std::sync::OnceLock<tauri::plugin::PluginHandle<tauri::Wry>> =
    std::sync::OnceLock::new();
#[cfg(target_os = "android")]
static SYSTEM_PLUGIN: std::sync::OnceLock<tauri::plugin::PluginHandle<tauri::Wry>> =
    std::sync::OnceLock::new();

/// Плагин «aconn-storage»: на Android регистрирует Kotlin StoragePlugin
/// (com.aconnector.app.StoragePlugin), на остальных — пустая заглушка.
fn storage_plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("aconn-storage")
        .setup(|_app, api| {
            #[cfg(target_os = "android")]
            {
                let handle =
                    api.register_android_plugin("com.aconnector.app", "StoragePlugin")?;
                let _ = STORAGE_PLUGIN.set(handle);
            }
            let _ = api;
            Ok(())
        })
        .build()
}

/// Плагин «aconn-system»: на Android регистрирует Kotlin SystemPlugin
/// (keepalive foreground service, battery optimization), на остальных — заглушка.
fn system_plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("aconn-system")
        .setup(|_app, api| {
            #[cfg(target_os = "android")]
            {
                let handle =
                    api.register_android_plugin("com.aconnector.app", "SystemPlugin")?;
                let _ = SYSTEM_PLUGIN.set(handle);
            }
            let _ = api;
            Ok(())
        })
        .build()
}

struct TauriUi {
    clip: Arc<dyn Clipboard>,
    app: Mutex<Option<AppHandle>>,
}
impl UiHost for TauriUi {
    fn clipboard_set(&self, k: &str, d: &str) -> Result<(), String> {
        self.clip.set(k, d)
    }
    fn clipboard_get(&self) -> Value {
        self.clip.get()
    }
    #[cfg(windows)]
    fn pick_folder(&self) -> Option<String> {
        let app = self.app.lock().unwrap().clone()?;
        let f = app.dialog().file().blocking_pick_folder();
        f.and_then(|p| p.into_path().ok())
            .map(|p| p.to_string_lossy().to_string())
    }
    #[cfg(not(windows))]
    fn pick_folder(&self) -> Option<String> {
        // Android: выбор папки из списка общих каталогов (fs.drives), без диалога
        None
    }
    #[cfg(windows)]
    fn arm_ask(&self) -> bool {
        win::arm_prompt()
    }
    #[cfg(not(windows))]
    fn arm_ask(&self) -> bool {
        false // на телефоне управлять телефоном нельзя
    }
    #[cfg(windows)]
    fn pres_ask(&self, nick: &str) -> bool {
        win::yes_no(
            "aConnector — пульт презентации",
            &format!(
                "{} хочет управлять презентацией: только листание слайдов и указка. Мышь и клавиатура недоступны. Разрешить?",
                nick
            ),
        )
    }
    #[cfg(not(windows))]
    fn pres_ask(&self, _nick: &str) -> bool {
        false // телефон — только пульт, не хост
    }
}

struct State {
    core: Arc<RpcCore>,
}

static ROOM_N: AtomicU32 = AtomicU32::new(0);

#[cfg(windows)]
fn spawn_room(app: &AppHandle, url: &str, title: &str) -> Result<String, String> {
    let n = ROOM_N.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    let label = format!("room-{}", n);
    tauri::WebviewWindowBuilder::new(
        app,
        &label,
        tauri::WebviewUrl::App(url.into()),
    )
    .title(title)
    .inner_size(1200.0, 800.0)
    .min_inner_size(360.0, 600.0)
    .on_navigation(|u| {
        applog::log(&format!("room nav: {}", u));
        true
    })
    .build()
    .map_err(|e| e.to_string())?;
    applog::log(&format!("room window opened: {} -> {}", label, url));
    Ok(label)
}

/// Android: отдельных окон нет — открываем комнату в том же вебвью.
#[cfg(not(windows))]
fn spawn_room(app: &AppHandle, url: &str, _title: &str) -> Result<String, String> {
    let w = app
        .get_webview_window("main")
        .ok_or_else(|| "no main window".to_string())?;
    let n = ROOM_N.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    w.eval(&format!("location.href={}", json!(url)))
        .map_err(|e| e.to_string())?;
    applog::log(&format!("room view opened: room-{} -> {}", n, url));
    Ok(format!("room-{}", n))
}

#[tauri::command]
async fn open_room(app: AppHandle, url: String, title: Option<String>) -> Result<String, String> {
    spawn_room(&app, &url, &title.unwrap_or_else(|| "aConnector — комната".into()))
}

// ---------- оверлей указки (Windows) ----------
#[cfg(windows)]
fn pres_overlay_open(app: &AppHandle, mon_idx: i64) {
    if app.get_webview_window("pres-pointer").is_some() {
        return;
    }
    let w = match tauri::WebviewWindowBuilder::new(
        app,
        "pres-pointer",
        tauri::WebviewUrl::App("pointer.html".into()),
    )
    .transparent(true)
    .decorations(false)
    .shadow(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .focused(false)
    .visible(true)
    .build()
    {
        Ok(w) => w,
        Err(e) => {
            applog::log(&format!("pres-pointer window: {}", e));
            return;
        }
    };
    let _ = w.set_ignore_cursor_events(true);
    // монитор: из pres.monitor (если задан) иначе главный
    if let Ok(mons) = app.available_monitors() {
        let mon = if mon_idx >= 0 && (mon_idx as usize) < mons.len() {
            Some(&mons[mon_idx as usize])
        } else {
            mons.first()
        };
        if let Some(m) = mon {
            let _ = w.set_position(tauri::Position::Physical(*m.position()));
            let _ = w.set_size(tauri::Size::Physical(*m.size()));
        }
    }
    // WS_EX_NOACTIVATE|TRANSPARENT|LAYERED|TOOLWINDOW: никогда не забирать фокус
    if let Ok(hwnd) = w.hwnd() {
        unsafe {
            use windows::Win32::UI::WindowsAndMessaging::*;
            let h = windows::Win32::Foundation::HWND(hwnd.0);
            let ex = GetWindowLongW(h, GWL_EXSTYLE);
            SetWindowLongW(
                h,
                GWL_EXSTYLE,
                ex | WS_EX_NOACTIVATE.0 as i32
                    | WS_EX_TRANSPARENT.0 as i32
                    | WS_EX_LAYERED.0 as i32
                    | WS_EX_TOOLWINDOW.0 as i32,
            );
        }
    }
    applog::log("pres-pointer overlay opened");
}

#[cfg(windows)]
fn pres_overlay_close(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("pres-pointer") {
        let _ = w.close();
    }
}

#[tauri::command]
async fn rpc(state: tauri::State<'_, State>, op: String, args: Value) -> Result<Value, String> {
    let core = state.core.clone();
    // never block the UI thread — clip/pick/arm run fine off-main with our impls
    tauri::async_runtime::spawn_blocking(move || core.dispatch(&op, &args))
        .await
        .map_err(|e| e.to_string())?
}

fn emit_native(app: &AppHandle, ev: &str, data: Value) {
    let _ = app.emit("native-ev", json!({"ev": ev, "data": data}));
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    applog::log("aConnector starting");

    #[cfg(windows)]
    let clip = Arc::new(WindowsClipboard::new());
    #[cfg(not(windows))]
    let clip = Arc::new(MemoryClipboard::new());

    #[cfg(windows)]
    let inj = Arc::new(WindowsInjector::new());
    #[cfg(not(windows))]
    let inj = Arc::new(NullInjector);

    let ui = Arc::new(TauriUi {
        clip: clip.clone(),
        app: Mutex::new(None),
    });
    let exe = std::env::current_exe()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| "aConnector".into());
    let core = Arc::new(RpcCore::new(ui.clone(), inj.clone(), exe));
    #[cfg(windows)]
    core.set_autostart_fn(|op, args| {
        let exe = std::env::current_exe()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| "aConnector.exe".into());
        aconn_core::autostart::autostart(&exe, op, args)
    });
    #[cfg(not(windows))]
    core.set_autostart_fn(|op, _args| match op {
        "app.autostart.get" => Ok(json!({"enabled": false, "supported": false})),
        _ => Err("autostart not supported on this platform".into()),
    });

    // app.releases: адрес страницы релизов, вшитый при сборке (build.rs из GITHUB_REPOSITORY)
    core.set_pre_dispatch(|op, _| match op {
        "app.releases" => Some(Ok(json!({"url": option_env!("ACONN_RELEASES_URL")}))),
        _ => None,
    });

    #[cfg(windows)]
    let autostart = std::env::args().any(|a| a == "--autostart");

    // tokio runtime: helper WS server (windows) + quic
    let rt = tokio::runtime::Runtime::new().expect("tokio rt");
    core.set_rt(rt.handle().clone());
    #[cfg(windows)]
    {
        let srv = {
            let _g = rt.enter();
            let store = aconn_core::applog::appdata_dir().join("helper.json");
            HelperServer::new(
                core.clone(),
                Some(store),
                Arc::new(|origin: &str| {
                    win::yes_no(
                        "aConnector — помощник",
                        &format!(
                            "Сайт {} хочет использовать помощника aConnector (доступ к файлам/управлению/буферу только с вашего разрешения). Разрешить?",
                            origin
                        ),
                    )
                }),
            )
        };
        rt.spawn({
            let srv = srv.clone();
            async move {
                if let Err(e) = srv.serve(47800).await {
                    applog::log(&format!("helper ws: {}", e));
                }
            }
        });
        {
            let srv = srv.clone();
            core.events.subscribe(move |ev, data| srv.broadcast(ev, data));
        }
    }
    std::mem::forget(rt); // keep runtime alive for process lifetime

    let core2 = core.clone();
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(storage_plugin())
        .plugin(system_plugin())
        .manage(State { core: core2 })
        .invoke_handler(tauri::generate_handler![rpc, open_room])
        .setup(move |app| {
            let handle = app.handle().clone();
            *ui.app.lock().unwrap() = Some(handle.clone());

            #[cfg(target_os = "android")]
            if let Some(h) = STORAGE_PLUGIN.get() {
                let h = h.clone();
                app.state::<State>().core.set_android_storage_fn(move |cmd| {
                    h.run_mobile_plugin::<serde_json::Value>(cmd, serde_json::json!({}))
                        .map_err(|e| e.to_string())
                });
            }

            #[cfg(target_os = "android")]
            if let Some(h) = SYSTEM_PLUGIN.get() {
                let h = h.clone();
                app.state::<State>().core.set_android_system_fn(move |cmd, args| {
                    h.run_mobile_plugin::<serde_json::Value>(cmd, args.clone())
                        .map_err(|e| e.to_string())
                });
            }

            // core events (quic-state/progress) -> webview 'native-ev'
            {
                let h = handle.clone();
                app.state::<State>().core.events.subscribe(move |ev, data| {
                    emit_native(&h, ev, data);
                });
            }

            // оверлей указки: открыть/закрыть по pres-armed/disarmed,
            // кадры указки — напрямую в окно pres-pointer
            #[cfg(windows)]
            {
                let h = handle.clone();
                let core = app.state::<State>().core.clone();
                app.state::<State>().core.events.subscribe(move |ev, data| {
                    match ev {
                        "pres-armed" => {
                            let h2 = h.clone();
                            let mon = core.pres.monitor();
                            let _ = h.run_on_main_thread(move || pres_overlay_open(&h2, mon));
                        }
                        "pres-disarmed" => {
                            let h2 = h.clone();
                            let _ = h.run_on_main_thread(move || pres_overlay_close(&h2));
                        }
                        "pres-monitor" => {
                            // смена монитора: пересоздать оверлей на новом
                            // (только если оверлей уже открыт — armed)
                            if h.get_webview_window("pres-pointer").is_some() {
                                let h2 = h.clone();
                                let mon = core.pres.monitor();
                                let _ = h.run_on_main_thread(move || {
                                    pres_overlay_close(&h2);
                                    pres_overlay_open(&h2, mon);
                                });
                            }
                        }
                        "pres-pointer" => {
                            let _ = h.emit_to("pres-pointer", "pres-pointer", data.clone());
                        }
                        _ => {}
                    }
                });
            }

            #[cfg(windows)]
            {
                // clipboard watcher -> native-ev 'clip'
                let clip_stop = Arc::new(AtomicBool::new(false));
                {
                    let h = handle.clone();
                    let c = clip.clone();
                    aconn_core::clip::start_watcher(c, move |content| {
                        emit_native(&h, "clip", content);
                    }, clip_stop.clone());
                }
                // injector disarm (Ctrl+Alt+End) -> native-ev 'disarmed'
                {
                    let h = handle.clone();
                    inj.on_disarm(move |reason| {
                        emit_native(&h, "disarmed", json!({"reason": reason}));
                    });
                    let stop = clip_stop.clone();
                    inj.start_hotkey_poll(stop);
                }

                // tray: Открыть / Выход
                let open = MenuItem::with_id(app, "open", "Открыть", true, None::<&str>)?;
                let quit = MenuItem::with_id(app, "quit", "Выход", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&open, &quit])?;
                let icon = app
                    .default_window_icon()
                    .cloned()
                    .unwrap_or_else(|| tauri::image::Image::new_owned(vec![0, 0, 0, 0], 1, 1));
                TrayIconBuilder::new()
                    .icon(icon)
                    .menu(&menu)
                    .tooltip("aConnector")
                    .on_menu_event(|app, ev| match ev.id().as_ref() {
                        "open" => {
                            if let Some(w) = app.get_webview_window("main") {
                                let _ = w.show();
                                let _ = w.set_focus();
                            }
                        }
                        "quit" => std::process::exit(0),
                        _ => {}
                    })
                    .build(app)?;

                if !autostart {
                    if let Some(w) = app.get_webview_window("main") {
                        let _ = w.show();
                        let _ = w.set_focus();
                    }
                }

                // --room-test: self-check of the room window (asInvoker build)
                if std::env::args().any(|a| a == "--room-test") {
                    let h = handle.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_secs(3));
                        let h2 = h.clone();
                        let _ = h.run_on_main_thread(move || {
                            match spawn_room(&h2, "room.html?mode=admin", "aConnector — комната TEST") {
                                Ok(l) => applog::log(&format!("room-test ok: {}", l)),
                                Err(e) => applog::log(&format!("room-test fail: {}", e)),
                            }
                        });
                    });
                }

                // --pres-smoke: тестовый крючок. Без диалога армит пульт,
                // шлёт next + кадры указки; баннер/оверлей работают по событиям.
                if std::env::args().any(|a| a == "--pres-smoke") {
                    let core = app.state::<State>().core.clone();
                    std::thread::spawn(move || {
                        std::thread::sleep(std::time::Duration::from_secs(2));
                        core.pres.arm("smoke-test");
                        std::thread::sleep(std::time::Duration::from_secs(2));
                        let _ = core.pres.key("next");
                        for i in 0..30 {
                            core.pres.pointer(&json!({
                                "x": 0.2 + 0.1 * (i % 6) as f64,
                                "y": 0.3,
                                "on": true,
                                "mode": "dot"
                            }));
                            std::thread::sleep(std::time::Duration::from_millis(350));
                        }
                    });
                }
            }
            #[cfg(not(windows))]
            {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.set_focus();
                }
            }
            Ok(())
        });

    #[cfg(windows)]
    {
        builder = builder.on_window_event(|w, ev| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = ev {
                // with autostart enabled, closing the MAIN window minimizes to tray;
                // room windows always close (their sessions die with the page)
                if w.label() != "main" { return; }
                let enabled = std::env::args().any(|a| a == "--autostart")
                    || autostart_query_enabled();
                if enabled {
                    api.prevent_close();
                    let _ = w.hide();
                }
            }
        });
    }

    let app = builder
        .build(tauri::generate_context!())
        .expect("tauri build");
    app.run(|_, _| {});
}

#[cfg(windows)]
fn autostart_query_enabled() -> bool {
    match aconn_core::autostart::autostart("x", "app.autostart.get", &json!({})) {
        Ok(v) => v["enabled"].as_bool().unwrap_or(false),
        Err(_) => false,
    }
}
