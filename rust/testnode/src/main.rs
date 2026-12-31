//! aconn-testnode — headless node for the E2E harness.
//! Usage:
//!   aconn-testnode --root <dir> --port <p> [--arm yes|no]
//!                  --approve-origin <origin> [--folder <dir>] [--store <file>]
//!
//! Runs the real aconn_core helper WS server (Recorder injector + memory
//! clipboard) plus test.* ops injected via RpcCore::set_pre_dispatch:
//!   test.recorded -> {events:[...]}      recorded input events
//!   test.armed    -> {armed}
//!   test.arm      {answer:bool}          change arm answer
//!   test.clip.get -> {kind,data}
//!   test.clip.set {kind,data}            set silently
//!   test.clip.push{kind,data}            simulate OS clip change -> 'clip' event to clients
//!   test.disarmed.push {reason}          broadcast 'disarmed' event
//!   test.approve  {origin,allow}         set origin approval
//!   test.asked    -> {count}             number of origin prompts
//!   test.root     -> {root}

use aconn_core::clip::{Clipboard, MemoryClipboard};
use aconn_core::helper_ws::HelperServer;
use aconn_core::input::{Injector, RecorderInjector};
use aconn_core::rpc::{RpcCore, UiHost};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

struct TestUi {
    clip: MemoryClipboard,
    arm_answer: Mutex<bool>,
    pres_answer: Mutex<Option<bool>>,
    folder: Option<String>,
}
impl UiHost for TestUi {
    fn clipboard_set(&self, k: &str, d: &str) -> Result<(), String> {
        self.clip.set(k, d)
    }
    fn clipboard_get(&self) -> Value {
        self.clip.get()
    }
    fn pick_folder(&self) -> Option<String> {
        self.folder.clone()
    }
    fn arm_ask(&self) -> bool {
        *self.arm_answer.lock().unwrap()
    }
    fn pres_ask(&self, _nick: &str) -> bool {
        self.pres_answer
            .lock()
            .unwrap()
            .unwrap_or_else(|| *self.arm_answer.lock().unwrap())
    }
}

#[tokio::main(flavor = "multi_thread")]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    let get = |k: &str| -> Option<String> {
        args.windows(2).find(|w| w[0] == k).map(|w| w[1].clone())
    };
    let root = get("--root").expect("--root required");
    let port: u16 = get("--port")
        .expect("--port required")
        .parse()
        .expect("--port int");
    let arm = get("--arm").unwrap_or_else(|| "no".into()) == "yes";
    let block_quic = args.iter().any(|a| a == "--block-quic");
    // --platform android: эмулируем Android-области — <root> это "emulated/0"
    let platform = get("--platform").unwrap_or_else(|| "windows".into());
    if platform == "android" {
        std::env::set_var("ACONN_PLATFORM", "android");
        std::env::set_var("ACONN_STORAGE_ROOT", &root);
    }
    let approve = get("--approve-origin");
    let folder = get("--folder").or_else(|| Some(root.clone()));
    let store = get("--store").map(std::path::PathBuf::from);

    std::fs::create_dir_all(&root).expect("root mkdir");
    if platform == "android" {
        // на «устройстве» общие каталоги существуют
        for d in aconn_core::fs::ANDROID_SHARED_DIRS {
            let _ = std::fs::create_dir_all(std::path::Path::new(&root).join(d));
        }
    }

    let clip = MemoryClipboard::new();
    let rec = Arc::new(RecorderInjector::new());
    let ui = Arc::new(TestUi {
        clip: clip.clone(),
        arm_answer: Mutex::new(arm),
        pres_answer: Mutex::new(None),
        folder,
    });
    let core = Arc::new(RpcCore::new(
        ui.clone(),
        rec.clone(),
        "aconn-testnode".into(),
    ));
    core.set_helper(true);
    core.set_rt(tokio::runtime::Handle::current());

    // пульт презентации: Fake-бэкенд (записывает клавиши, отдаёт сценарий слайдов)
    let fake_pres = Arc::new(aconn_core::pres::FakeBackend::new());
    core.pres.set_fake(fake_pres.clone());

    // autostart: in-memory, never runs real schtasks
    let fake_auto = Mutex::new(false);
    core.set_autostart_fn(move |op, a| {
        let mut g = fake_auto.lock().unwrap();
        match op {
            "app.autostart.get" => Ok(json!({"enabled": *g})),
            "app.autostart.set" => {
                *g = a["enabled"].as_bool().unwrap_or(false);
                Ok(json!({"ok": true}))
            }
            _ => Err("bad".into()),
        }
    });

    // test.* hook; srv populated after HelperServer is constructed
    let srv_slot: Arc<OnceLock<Arc<HelperServer>>> = Arc::new(OnceLock::new());
    let asked = Arc::new(AtomicU64::new(0));
    let weak_core = Arc::downgrade(&core);
    {
        let rec = rec.clone();
        let clip = clip.clone();
        let ui = ui.clone();
        let slot = srv_slot.clone();
        let asked = asked.clone();
        let rootc = root.clone();
        core.set_pre_dispatch(move |op, args| {
            if block_quic && op.starts_with("quic.") {
                return Some(Err("quic disabled (--block-quic)".into()));
            }
            let srv = || slot.get().cloned();
            Some(match op {
                "test.recorded" => Ok(json!({"events": rec.log()})),
                "test.armed" => Ok(json!({"armed": rec.armed()})),
                "test.arm" => {
                    *ui.arm_answer.lock().unwrap() = args["answer"].as_bool().unwrap_or(false);
                    Ok(json!({"ok": true}))
                }
                "test.clip.get" => Ok(clip.get()),
                "test.clip.set" => clip
                    .set(args["kind"].as_str().unwrap_or("text"),
                         args["data"].as_str().unwrap_or(""))
                    .map(|_| json!({"ok": true})),
                "test.clip.push" => {
                    let _ = clip.set(
                        args["kind"].as_str().unwrap_or("text"),
                        args["data"].as_str().unwrap_or(""),
                    );
                    if let Some(s) = srv() {
                        s.broadcast("clip", json!({"kind": args["kind"], "data": args["data"]}));
                    }
                    Ok(json!({"ok": true}))
                }
                "test.disarmed.push" => {
                    if let Some(s) = srv() {
                        s.broadcast("disarmed", json!({"reason": args["reason"]}));
                    }
                    Ok(json!({"ok": true}))
                }
                "test.approve" => {
                    if let Some(s) = srv() {
                        s.set_approval(
                            args["origin"].as_str().unwrap_or(""),
                            args["allow"].as_bool().unwrap_or(false),
                        );
                    }
                    Ok(json!({"ok": true}))
                }
                "test.asked" => Ok(json!({"count": asked.load(Ordering::SeqCst)})),
                "test.root" => Ok(json!({"root": rootc})),
                "test.fs.allowed" => Ok(json!({
                    "allowed": weak_core.upgrade().map(|c| c.fs.allowed()).unwrap_or(false)
                })),
                // ---------- пульт презентации (Fake-бэкенд) ----------
                "test.pres.answer" => {
                    *ui.pres_answer.lock().unwrap() = args["answer"].as_bool();
                    Ok(json!({"ok": true}))
                }
                "test.pres.keys" => Ok(json!({"keys": fake_pres.keys()})),
                "test.pres.slide" => {
                    fake_pres.set_slide(
                        args["slide"].as_i64().unwrap_or(1),
                        args["notes"].as_str().unwrap_or(""),
                    );
                    if let Some(t) = args["cur"].as_str() {
                        fake_pres.set_thumb(args["slide"].as_i64().unwrap_or(1), t);
                    }
                    if let Some(t) = args["next"].as_str() {
                        fake_pres.set_thumb(args["slide"].as_i64().unwrap_or(1) + 1, t);
                    }
                    Ok(json!({"ok": true}))
                }
                "test.pres.fail" => {
                    *fake_pres.fail.lock().unwrap() = args["on"].as_bool().unwrap_or(false);
                    Ok(json!({"ok": true}))
                }
                _ => return None,
            })
        });
    }

    // auto-approve only the given origin; count prompts
    let approve_clone = approve.clone();
    let asked2 = asked.clone();
    let ask = Arc::new(move |o: &str| -> bool {
        asked2.fetch_add(1, Ordering::SeqCst);
        approve_clone.as_deref().map(|a| a == o).unwrap_or(false) || o == "aconn-e2e"
    });

    let srv = HelperServer::new(core.clone(), store, ask);
    {
        let srv2 = srv.clone();
        core.events.subscribe(move |ev, data| srv2.broadcast(ev, data));
    }
    // test-harness channel is always approved (independent of test scenarios)
    srv.set_approval("aconn-e2e", true);
    let _ = srv_slot.set(srv.clone());
    // pre-approve the harness origin so the first connect doesn't prompt
    if let Some(o) = &approve {
        srv.set_approval(o, true);
    }
    eprintln!("aconn-testnode ready on 127.0.0.1:{} root={}", port, root);
    srv.serve(port).await.expect("serve");
}
