//! Port of SelfTest.cs (16 cases) + extras: NUL, UNC, \\?\, junction escape,
//! RPC dispatch errors, schtasks strings, injector mapping, origin approval.

use crate::autostart::{build_create_command, build_delete_command};
use crate::clip::Clipboard;
use crate::fs::FileService;
use crate::input::{map_to_absolute, MonitorRect, RecorderInjector};
use crate::input::Injector;
use serde_json::json;
use std::fs;
use std::path::PathBuf;

fn tmpdir(tag: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("aconn_test_{}_{}", tag, std::process::id()));
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    fs::create_dir_all(d.join("sub")).unwrap();
    fs::write(d.join("a.txt"), "hi").unwrap();
    d
}

fn canon_tmp(d: &PathBuf) -> String {
    // temp dir itself may be under a symlinked path
    let c = fs::canonicalize(d).unwrap().to_string_lossy().to_string();
    c.strip_prefix(r"\\?\").unwrap_or(&c).to_string()
}

#[test]
fn folder_scope_rules() {
    let tmp = tmpdir("fscope");
    let tmpc = canon_tmp(&tmp);
    let sibling = tmpc.clone() + "X";
    fs::create_dir_all(&sibling).unwrap();
    let fsv = FileService::new();

    fsv.configure("folder", &tmpc, false);
    assert!(fsv.check_path(&format!("{}\\a.txt", tmpc), false).is_ok(), "child allowed");
    assert!(fsv.check_path(&format!("{}\\sub", tmpc), false).is_ok(), "subdir allowed");
    assert!(fsv.check_path(&tmpc, false).is_ok(), "root itself allowed");
    assert!(fsv.check_path(&format!("{}\\..\\x", tmpc), false).is_err(), ".. escape denied");
    assert!(fsv.check_path(&sibling, false).is_err(), "sibling-prefix denied");
    assert!(fsv.check_path(&format!("{}\\a.txt", tmpc), true).is_err(), "write denied (read-only)");
    let od = fsv.check_path("D:\\", false);
    assert!(od.is_err() || od.unwrap().to_string_lossy().to_lowercase()
        .starts_with(&tmpc.to_lowercase()), "other drive denied or under root");

    fsv.configure("folder", &tmpc, true);
    assert!(fsv.check_path(&format!("{}\\b.txt", tmpc), true).is_ok(), "write allowed when writable");
    assert!(fsv.check_path(&sibling, true).is_err(), "write outside still denied");

    let _ = fs::remove_dir_all(&tmp);
    let _ = fs::remove_dir_all(&sibling);
}

// ---------- Android scope rules (platform-independent) ----------

#[test]
fn android_root_ok_rules() {
    use crate::fs::android_root_ok;
    let s = "/storage/emulated/0";
    assert!(android_root_ok(s, "/storage/emulated/0/Download"), "Download ok");
    assert!(android_root_ok(s, "/storage/emulated/0/Download/aConnector"), "nested ok");
    assert!(android_root_ok(s, "/storage/emulated/0/Pictures"), "Pictures ok");
    assert!(!android_root_ok(s, "/storage/emulated/0"), "storage root itself not a folder scope");
    assert!(!android_root_ok(s, "/storage/emulated/0/DownloadX"), "sibling prefix denied");
    assert!(!android_root_ok(s, "/storage/emulated/0/download"), "case-sensitive: lowercase denied");
    assert!(!android_root_ok(s, "/sdcard/Download"), "other root denied");
    // Windows-style test root (testnode) — normalized to '/' before call
    let sw = r"C:\Temp\em0".replace('\\', "/");
    let rw = r"C:\Temp\em0\Download".replace('\\', "/");
    assert!(android_root_ok(&sw, &rw), "windows test root works after normalization");
}

#[test]
fn android_fs_scope() {
    // emulate /storage/emulated/0 with a temp dir
    let tmp = tmpdir("andscope");
    let root = tmp.join("em0");
    fs::create_dir_all(root.join("Download").join("aConnector")).unwrap();
    fs::create_dir_all(root.join("DCIM")).unwrap();
    fs::write(root.join("Download").join("a.txt"), "hi").unwrap();
    fs::write(root.join("secret.txt"), "no").unwrap();
    let root_c = canon_tmp(&root);
    let dl = format!("{}/Download", root_c);

    let fsv = FileService::new_for(crate::fs::Platform::Android, root_c.clone());

    // nothing allowed before fs.config
    assert!(fsv.check_path(&format!("{}/a.txt", dl), false).is_err(), "denied before config");

    // folder scope = Download
    fsv.configure("folder", &dl, false);
    assert!(fsv.check_path(&format!("{}/a.txt", dl), false).is_ok(), "child in shared dir ok");
    assert!(fsv.check_path(&format!("{}/aConnector", dl), false).is_ok(), "nested ok");
    assert!(fsv.check_path(&format!("{}/..", dl), false).is_err(), ".. escape denied");
    assert!(fsv.check_path(&format!("{}/../DCIM", dl), false).is_err(), "sibling shared dir denied");
    assert!(fsv.check_path(&format!("{}/secret.txt", root_c), false).is_err(), "outside scope denied");
    assert!(fsv.check_path(&format!("{}/a.txt", dl), true).is_err(), "write denied read-only");
    // case-sensitivity on android
    let dl_low = format!("{}/download", root_c);
    assert!(fsv.check_path(&format!("{}/a.txt", dl_low), false).is_err(), "lowercase path denied");

    // non-shared folder rejected at configure
    fsv.configure("folder", &root_c, false);
    assert!(!fsv.allowed(), "storage root itself not allowed as folder scope");

    // «Вся память» = whole storage_root
    fsv.configure("all", "", false);
    assert!(fsv.check_path(&format!("{}/secret.txt", root_c), false).is_ok(), "all: storage child ok");
    assert!(fsv.check_path(&format!("{}/DCIM", root_c), false).is_ok(), "all: shared dir ok");
    assert!(fsv.check_path(&format!("{}/../x", root_c), false).is_err(), "all: escape denied");
    assert!(fsv.check_path("relative/path", false).is_err(), "all: relative denied");
    assert!(fsv.check_path(&format!("{}/a\0.txt", root_c), false).is_err(), "all: NUL denied");
    // drives list = shared dirs
    let d = fsv.handle("fs.drives", &json!({})).unwrap();
    let arr = d.as_array().unwrap();
    assert_eq!(arr.len(), 6, "six shared dirs");
    assert!(arr.iter().any(|e| e["name"].as_str().unwrap().ends_with("/Download")));

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn drive_scope_rules() {
    let tmp = tmpdir("dscope");
    let tmpc = canon_tmp(&tmp);
    let drive = format!("{}:\\", tmpc.chars().next().unwrap());
    let fsv = FileService::new();
    fsv.configure("drive", &drive, false);
    assert!(fsv.check_path(&drive, false).is_ok(), "drive root allowed");
    assert!(fsv.check_path(&tmpc, false).is_ok(), "path on drive allowed");
    let other = if drive.starts_with('C') || drive.starts_with('c') { "D:\\" } else { "C:\\" };
    let od = fsv.check_path(other, false);
    if od.is_ok() {
        // only acceptable if that drive exists AND equals configured drive (won't)
        assert_eq!(od.unwrap().to_string_lossy().to_lowercase(), drive.to_lowercase());
    }
    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn all_scope_rules() {
    let fsv = FileService::new();
    fsv.configure("all", "", false);
    assert!(fsv.check_path("C:\\", false).is_ok(), "all: C:\\ allowed");
    assert!(fsv.check_path("foo\\bar", false).is_err(), "all: relative denied");
    assert!(fsv.check_path("C:\\x.txt", true).is_err(), "all: write denied read-only");
}

#[test]
fn extras_malicious_paths() {
    let tmp = tmpdir("mal");
    let tmpc = canon_tmp(&tmp);
    let fsv = FileService::new();
    fsv.configure("folder", &tmpc, false);

    // NUL byte
    assert!(fsv.check_path(&format!("{}\\a\0.txt", tmpc), false).is_err(), "NUL denied");
    // UNC
    assert!(fsv.check_path(r"\\server\share\x", false).is_err(), "UNC denied");
    // \\?\ verbatim prefix pointing inside root — canonicalizes to allowed path
    let vp = format!(r"\\?\{}", tmpc);
    assert!(fsv.check_path(&vp, false).is_ok(), "\\?\\ inside root resolves");
    // \\?\ prefix pointing outside — denied
    assert!(fsv.check_path(r"\\?\C:\Windows\System32", false).is_err(), "\\?\\ escape denied");

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
#[cfg(windows)]
fn junction_escape_denied() {
    let tmp = tmpdir("junc");
    let tmpc = canon_tmp(&tmp);
    let outside = tmpdir("junc_out");
    let outsidec = canon_tmp(&outside);
    let link = tmp.join("escape");
    // NTFS junction to a dir outside the scope
    let st = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J", link.to_str().unwrap(), &outsidec])
        .output()
        .unwrap();
    assert!(st.status.success(), "mklink failed");
    let fsv = FileService::new();
    fsv.configure("folder", &tmpc, false);
    let r = fsv.check_path(&format!("{}\\escape", tmpc), false);
    assert!(r.is_err(), "junction escape must be denied after canonicalization");

    let _ = fs::remove_dir(&link);
    let _ = fs::remove_dir_all(&tmp);
    let _ = fs::remove_dir_all(&outside);
}

#[test]
fn read_write_ops() {
    let tmp = tmpdir("ops");
    let tmpc = canon_tmp(&tmp);
    let fsv = FileService::new();
    fsv.configure("folder", &tmpc, true);
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD.encode("hello world");
    fsv.handle("fs.write", &json!({"path": format!("{}\\w.bin", tmpc), "data": b64,"offset": 0, "truncate": true})).unwrap();
    let r = fsv.handle("fs.read", &json!({"path": format!("{}\\w.bin", tmpc), "offset": 0, "length": 1048576})).unwrap();
    let data = base64::engine::general_purpose::STANDARD.decode(r["data"].as_str().unwrap()).unwrap();
    assert_eq!(data, b"hello world");
    assert_eq!(r["eof"], true);
    // offset write
    let b64b = base64::engine::general_purpose::STANDARD.encode("XY");
    fsv.handle("fs.write", &json!({"path": format!("{}\\w.bin", tmpc), "data": b64b, "offset": 6})).unwrap();
    assert_eq!(fs::read_to_string(tmp.join("w.bin")).unwrap(), "hello XYrld");
    // list/stat/mkdir/rename/delete
    assert!(fsv.handle("fs.stat", &json!({"path": format!("{}\\w.bin", tmpc)})).unwrap()["size"].as_u64().unwrap() == 11);
    let l = fsv.handle("fs.list", &json!({"path": tmpc})).unwrap();
    assert!(l.as_array().unwrap().iter().any(|e| e["name"] == "w.bin" && e["isDir"] == false));
    fsv.handle("fs.mkdir", &json!({"path": format!("{}\\mk", tmpc)})).unwrap();
    fsv.handle("fs.rename", &json!({"from": format!("{}\\w.bin", tmpc), "to": format!("{}\\w2.bin", tmpc)})).unwrap();
    fsv.handle("fs.delete", &json!({"path": format!("{}\\w2.bin", tmpc)})).unwrap();
    assert!(!tmp.join("w2.bin").exists());

    let _ = fs::remove_dir_all(&tmp);
}

#[test]
fn rpc_dispatch() {
    use crate::clip::MemoryClipboard;
    use crate::rpc::{RpcCore, UiHost};
    use std::sync::Arc;
    struct U(MemoryClipboard);
    impl UiHost for U {
        fn clipboard_set(&self, k: &str, d: &str) -> Result<(), String> { self.0.set(k, d) }
        fn clipboard_get(&self) -> serde_json::Value { self.0.get() }
        fn pick_folder(&self) -> Option<String> { None }
        fn arm_ask(&self) -> bool { true }
    }
    let core = RpcCore::new(
        Arc::new(U(MemoryClipboard::new())),
        Arc::new(RecorderInjector::new()),
        "x.exe".into(),
    );
    assert_eq!(core.dispatch("ping", &json!({})).unwrap()["ok"], json!(true));
    assert!(core.dispatch("bogus.op", &json!({})).is_err());
    // raw json round-trip
    let r = core.handle_json(r#"{"id":7,"op":"ping","args":{}}"#);
    let v: serde_json::Value = serde_json::from_str(&r).unwrap();
    assert_eq!(v["id"], 7);
    assert_eq!(v["ok"], true);
    // not configured: fs denied
    let r = core.handle_json(r#"{"id":8,"op":"fs.list","args":{"path":"C:\\"}}"#);
    assert!(serde_json::from_str::<serde_json::Value>(&r).unwrap()["error"].is_string());
}

#[test]
fn schtasks_commands() {
    let cmd = build_create_command("C:\\Tools\\aConnector.exe");
    assert!(cmd.contains("/SC ONLOGON"));
    assert!(cmd.contains("/RL HIGHEST"));
    assert!(cmd.contains("/TN \"aConnector\""));
    assert!(cmd.contains("--autostart"));
    assert!(cmd.contains("\\\"C:\\Tools\\aConnector.exe\\\""));
    let del = build_delete_command();
    assert!(del.contains("/Delete /TN aConnector /F"));
}

#[test]
fn injector_mapping() {
    // monitor at (-1920, 0) 1920x1080 inside virtual screen (-1920,0,3840,1080)
    let mon = MonitorRect { index: 1, x: -1920, y: 0, w: 1920, h: 1080, primary: false };
    let vs = (-1920, 0, 3840, 1080);
    // normalized center of left monitor -> absolute x = -960 -> nx = (-960+1920)*65535/3840
    let (nx, ny) = map_to_absolute(&mon, vs, 0.5, 0.5);
    assert_eq!(nx, (960.0f64 * 65535.0 / 3839.0).round() as i32);
    assert_eq!(ny, (540.0f64 * 65535.0 / 1079.0).round() as i32);
    // corner
    let (nx0, _) = map_to_absolute(&mon, vs, 0.0, 0.0);
    assert_eq!(nx0, 0);
}

#[test]
fn recorder_injector() {
    let r = RecorderInjector::new();
    assert!(!r.armed());
    // disarmed: silently dropped (C# Inject no-op), nothing recorded
    assert!(r.inject(&json!({"kind":"move","x":0.5,"y":0.5})).is_ok());
    assert!(r.log().is_empty());
    r.arm();
    r.inject(&json!({"kind":"move","x":0.5,"y":0.5})).unwrap();
    assert_eq!(r.log().len(), 1);
    r.disarm("op");
    assert!(!r.armed());
}

#[tokio::test(flavor = "multi_thread")]
async fn helper_ws_origin_flow() {
    use crate::clip::MemoryClipboard;
    use crate::helper_ws::HelperServer;
    use crate::rpc::{RpcCore, UiHost};
    use std::sync::Arc;
    struct U(MemoryClipboard);
    impl UiHost for U {
        fn clipboard_set(&self, k: &str, d: &str) -> Result<(), String> { self.0.set(k, d) }
        fn clipboard_get(&self) -> serde_json::Value { self.0.get() }
        fn pick_folder(&self) -> Option<String> { None }
        fn arm_ask(&self) -> bool { true }
    }
    let core = Arc::new(RpcCore::new(
        Arc::new(U(MemoryClipboard::new())),
        Arc::new(RecorderInjector::new()),
        "x.exe".into(),
    ));
    // ask callback approves only origins containing "ok"
    let srv = HelperServer::new(core, None, Arc::new(|o: &str| o.contains("ok")));
    let port = 47981u16;
    let srv2 = srv.clone();
    tokio::spawn(async move { srv2.serve(port).await });
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;

    async fn ws_conn(origin: &str) -> bool {
        use futures_util::{SinkExt, StreamExt};
        let req = tokio_tungstenite::tungstenite::http::Request::builder()
            .uri(format!("ws://127.0.0.1:47981/ws"))
            .header("Host", "127.0.0.1:47981")
            .header("Origin", origin)
            .header("Sec-WebSocket-Key", tokio_tungstenite::tungstenite::handshake::client::generate_key())
            .header("Sec-WebSocket-Version", "13")
            .header("Connection", "Upgrade")
            .header("Upgrade", "websocket")
            .body(())
            .unwrap();
        match tokio_tungstenite::connect_async(req).await {
            Ok((mut ws, _)) => {
                ws.send(tokio_tungstenite::tungstenite::Message::Text(
                    r#"{"id":1,"op":"ping"}"#.into(),
                )).await.unwrap();
                matches!(ws.next().await, Some(Ok(tokio_tungstenite::tungstenite::Message::Text(_))))
            }
            Err(_) => false,
        }
    }

    // denied origin rejected without prompt-second-time
    assert!(!ws_conn("http://evil.test").await);
    assert!(!ws_conn("http://evil.test").await);
    assert_eq!(srv.asked.load(std::sync::atomic::Ordering::SeqCst), 1, "denial remembered, no second prompt");
    // approved origin works
    assert!(ws_conn("http://ok.test").await);
    assert!(ws_conn("http://ok.test").await);
    assert_eq!(srv.asked.load(std::sync::atomic::Ordering::SeqCst), 2);
}

// ---------- QUIC transport ----------

use crate::quic::{parse_stun_response, QuicCore};
use crate::rpc::EventBus;
use std::net::{SocketAddr, UdpSocket};
use std::sync::Arc;

struct QPair {
    a: Arc<QuicCore>,
    b: Arc<QuicCore>,
    fsa: Arc<FileService>,
    fsb: Arc<FileService>,
    ev: EventBus,
    dir_a: PathBuf,
    dir_b: PathBuf,
}

async fn qprep(q: &Arc<QuicCore>, fs: &Arc<FileService>, ev: &EventBus, key: &str) -> serde_json::Value {
    q.dispatch_async(fs, ev, "quic.prepare", &json!({"peerKey": key})).await.unwrap()
}

async fn qconn(
    q: &Arc<QuicCore>,
    fs: &Arc<FileService>,
    ev: &EventBus,
    key: &str,
    remote: Vec<String>,
    fp: &str,
    role: &str,
) -> Result<serde_json::Value, String> {
    q.dispatch_async(
        fs,
        ev,
        "quic.connect",
        &json!({"peerKey": key, "remote": remote, "remoteFp": fp, "role": role}),
    )
    .await
}

fn mk_pair(tag: &str, writable_b: bool) -> QPair {
    std::env::set_var("ACONN_TEST", "1");
    let da = tmpdir(&format!("qa_{}", tag));
    let db = tmpdir(&format!("qb_{}", tag));
    let fsa = Arc::new(FileService::new());
    let fsb = Arc::new(FileService::new());
    fsa.configure("folder", &canon_tmp(&da), true);
    fsb.configure("folder", &canon_tmp(&db), writable_b);
    QPair {
        a: Arc::new(QuicCore::new()),
        b: Arc::new(QuicCore::new()),
        fsa,
        fsb,
        ev: EventBus::default(),
        dir_a: da,
        dir_b: db,
    }
}

async fn qlink(p: &QPair, key: &str) {
    let pa = qprep(&p.a, &p.fsa, &p.ev, key).await;
    let pb = qprep(&p.b, &p.fsb, &p.ev, key).await;
    let ca: Vec<String> = pa["candidates"].as_array().unwrap().iter().map(|v| v.as_str().unwrap().into()).collect();
    let cb: Vec<String> = pb["candidates"].as_array().unwrap().iter().map(|v| v.as_str().unwrap().into()).collect();
    let fa = pa["fp"].as_str().unwrap().to_string();
    let fb = pb["fp"].as_str().unwrap().to_string();
    let (ra, rb) = tokio::join!(
        qconn(&p.a, &p.fsa, &p.ev, key, cb, &fb, "client"),
        qconn(&p.b, &p.fsb, &p.ev, key, ca, &fa, "server"),
    );
    ra.unwrap();
    rb.unwrap();
}

fn mk_file(path: &std::path::Path, size: usize) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let f = fs::File::create(path).unwrap();
    let mut w = std::io::BufWriter::new(f);
    let mut h = Sha256::new();
    let mut block = vec![0u8; 4 * 1024 * 1024];
    let mut s: u64 = 0x9e3779b97f4a7c15;
    for i in 0..block.len() {
        s ^= s << 13;
        s ^= s >> 7;
        s ^= s << 17;
        block[i] = (s >> 32) as u8;
    }
    let mut left = size;
    use std::io::Write;
    while left > 0 {
        let n = left.min(block.len());
        w.write_all(&block[..n]).unwrap();
        h.update(&block[..n]);
        left -= n;
    }
    w.flush().unwrap();
    h.finalize().into()
}

fn sha_file(path: &std::path::Path) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let mut f = fs::File::open(path).unwrap();
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 4 * 1024 * 1024];
    loop {
        use std::io::Read;
        match f.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => h.update(&buf[..n]),
        }
    }
    h.finalize().into()
}

#[tokio::test(flavor = "multi_thread")]
async fn quic_loopback_1gib() {
    let p = mk_pair("loop", true);
    let key = "k1";
    qlink(&p, key).await;
    // authorize на стороне B
    p.b.dispatch_async(&p.fsb, &p.ev, "quic.authorize", &json!({"peerKey": key, "fs": true})).await.unwrap();
    p.a.dispatch_async(&p.fsa, &p.ev, "quic.authorize", &json!({"peerKey": key, "fs": true})).await.unwrap();

    let src = p.dir_b.join("g1.bin");
    let want = mk_file(&src, 1024 * 1024 * 1024);

    // download B->A
    let dl = p.dir_a.join("dl.bin");
    let r = p.a.dispatch_async(&p.fsa, &p.ev, "quic.download", &json!({
        "peerKey": key, "remotePath": src.to_string_lossy(), "localPath": dl.to_string_lossy(),
    })).await.unwrap();
    let mbps = r["mbps"].as_f64().unwrap();
    assert_eq!(sha_file(&dl), want, "download hash");
    println!("QUIC loopback download 1GiB: {:.1} MB/s", mbps);

    // upload A->B
    let up = p.dir_b.join("up.bin");
    let r = p.a.dispatch_async(&p.fsa, &p.ev, "quic.upload", &json!({
        "peerKey": key, "localPath": dl.to_string_lossy(), "remotePath": up.to_string_lossy(),
    })).await.unwrap();
    let mbps = r["mbps"].as_f64().unwrap();
    assert_eq!(sha_file(&up), want, "upload hash");
    println!("QUIC loopback upload 1GiB: {:.1} MB/s", mbps);

    let _ = fs::remove_dir_all(&p.dir_a);
    let _ = fs::remove_dir_all(&p.dir_b);
}

#[tokio::test(flavor = "multi_thread")]
async fn quic_wrong_fp_rejected() {
    let p = mk_pair("fp", true);
    let key = "k2";
    let pa = qprep(&p.a, &p.fsa, &p.ev, key).await;
    let pb = qprep(&p.b, &p.fsb, &p.ev, key).await;
    let ca: Vec<String> = pa["candidates"].as_array().unwrap().iter().map(|v| v.as_str().unwrap().into()).collect();
    let cb: Vec<String> = pb["candidates"].as_array().unwrap().iter().map(|v| v.as_str().unwrap().into()).collect();
    let bad = "00".repeat(32);
    let (ra, rb) = tokio::join!(
        qconn(&p.a, &p.fsa, &p.ev, key, cb, &bad, "client"),
        qconn(&p.b, &p.fsb, &p.ev, key, ca, &bad, "server"),
    );
    assert!(ra.is_err() && rb.is_err(), "wrong fp must fail handshake");
}

#[tokio::test(flavor = "multi_thread")]
async fn quic_unauthorized_denied() {
    let p = mk_pair("unauth", true);
    let key = "k3";
    qlink(&p, key).await;
    let f = p.dir_b.join("a.txt");
    let r = p.a.dispatch_async(&p.fsa, &p.ev, "quic.readToJs", &json!({
        "peerKey": key, "remotePath": f.to_string_lossy(), "offset": 0, "len": 10,
    })).await;
    assert!(r.is_err(), "read without authorize must be denied");
    // после authorize — работает
    p.b.dispatch_async(&p.fsb, &p.ev, "quic.authorize", &json!({"peerKey": key, "fs": true})).await.unwrap();
    let r = p.a.dispatch_async(&p.fsa, &p.ev, "quic.readToJs", &json!({
        "peerKey": key, "remotePath": f.to_string_lossy(), "offset": 0, "len": 2,
    })).await.unwrap();
    assert_eq!(r["size"].as_u64().unwrap(), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn quic_path_escape_denied() {
    let p = mk_pair("esc", true);
    let key = "k4";
    qlink(&p, key).await;
    p.b.dispatch_async(&p.fsb, &p.ev, "quic.authorize", &json!({"peerKey": key, "fs": true})).await.unwrap();
    let root = canon_tmp(&p.dir_b);
    for path in [
        "C:\\Windows\\System32\\drivers\\etc\\hosts",
        &format!("{}\\..\\..\\escape", root),
        &(root.clone() + "X\\a.txt"),
    ] {
        let r = p.a.dispatch_async(&p.fsa, &p.ev, "quic.readToJs", &json!({
            "peerKey": key, "remotePath": path, "offset": 0, "len": 4,
        })).await;
        assert!(r.is_err(), "escape {} must be denied", path);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn quic_readonly_write_denied() {
    let p = mk_pair("ro", false); // scope B — только чтение
    let key = "k5";
    qlink(&p, key).await;
    p.b.dispatch_async(&p.fsb, &p.ev, "quic.authorize", &json!({"peerKey": key, "fs": true})).await.unwrap();
    let f = p.dir_b.join("no.bin");
    let r = p.a.dispatch_async(&p.fsa, &p.ev, "quic.writeFromJs", &json!({
        "peerKey": key, "remotePath": f.to_string_lossy(), "offset": 0, "size": 10, "bytes": "",
    })).await;
    assert!(r.is_err(), "write to read-only scope denied");
}

#[tokio::test(flavor = "multi_thread")]
async fn quic_timeout_peer_silent() {
    let p = mk_pair("to", true);
    let key = "k6";
    let pa = qprep(&p.a, &p.fsa, &p.ev, key).await;
    let _ = pa;
    // немой UDP-сокет: принимает, не отвечает
    let silent = UdpSocket::bind("127.0.0.1:0").unwrap();
    let saddr: SocketAddr = silent.local_addr().unwrap();
    let t0 = std::time::Instant::now();
    let r = qconn(&p.a, &p.fsa, &p.ev, key, vec![saddr.to_string()], &"aa".repeat(32), "client").await;
    let el = t0.elapsed();
    assert!(r.is_err(), "silent peer must fail");
    assert!(el < std::time::Duration::from_secs(8), "timeout within ~5s (got {:?})", el);
    let st = p.a.dispatch_async(&p.fsa, &p.ev, "quic.state", &json!({"peerKey": key})).await.unwrap();
    assert_eq!(st["state"].as_str().unwrap(), "failed");
}

#[test]
fn stun_parse_xormapped() {
    // canned Binding Success: XOR-MAPPED-ADDRESS 1.2.3.4:5000
    let tid: [u8; 12] = [1,2,3,4,5,6,7,8,9,10,11,12];
    let mut r = vec![0x01, 0x01, 0x00, 0x0C];
    r.extend_from_slice(&0x2112A442u32.to_be_bytes());
    r.extend_from_slice(&tid);
    r.extend_from_slice(&0x0020u16.to_be_bytes());
    r.extend_from_slice(&8u16.to_be_bytes());
    r.push(0); r.push(0x01);
    r.extend_from_slice(&(5000u16 ^ 0x2112).to_be_bytes());
    let ip = [1u8,2,3,4];
    for i in 0..4 { r.push(ip[i] ^ 0x2112A442u32.to_be_bytes()[i]); }
    let got = parse_stun_response(&r, &tid).unwrap();
    assert_eq!(got, "1.2.3.4:5000".parse::<SocketAddr>().unwrap());
    assert!(parse_stun_response(&r[..10], &tid).is_none());
    let mut bad = r.clone(); bad[8] ^= 0xFF;
    assert!(parse_stun_response(&bad, &tid).is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn quic_impaired_link() {
    // UDP relay: 40 мс задержка в одну сторону + 0.5% потерь
    let delay = std::time::Duration::from_millis(40);
    let loss = 0.005f64;

    async fn relay(sa_port: std::net::SocketAddr, sb_port: std::net::SocketAddr, b_addr: SocketAddr, delay: std::time::Duration, loss: f64) {
        // sa получает от A -> шлёт в B через sb; sb получает от B -> шлёт в A через sa
        let sa = tokio::net::UdpSocket::bind(sa_port).await.unwrap();
        let sb = tokio::net::UdpSocket::bind(sb_port).await.unwrap();
        let a_addr = Arc::new(std::sync::Mutex::new(None::<SocketAddr>));
        let sa2 = Arc::new(sa); let sb2 = Arc::new(sb);
        let sb3 = sb2.clone(); let sa4 = sa2.clone();
        let a2 = a_addr.clone();
        tokio::spawn(async move {
            let mut buf = vec![0u8; 65536];
            loop {
                match sa2.recv_from(&mut buf).await {
                    Ok((n, src)) => {
                        if src != b_addr { *a2.lock().unwrap() = Some(src); }
                        let sb = sb2.clone(); let data = buf[..n].to_vec();
                        tokio::spawn(async move {
                            tokio::time::sleep(delay).await;
                            if rand::random::<f64>() > loss { let _ = sb.send_to(&data, b_addr).await; }
                        });
                    }
                    Err(_) => return,
                }
            }
        });
        let sa3 = sa4; let a3 = a_addr.clone();
        tokio::spawn(async move {
            let mut buf = vec![0u8; 65536];
            loop {
                match sb3.recv_from(&mut buf).await {
                    Ok((n, _src)) => {
                        let dst = *a3.lock().unwrap();
                        if let Some(dst) = dst {
                            let sa = sa3.clone(); let data = buf[..n].to_vec();
                            tokio::spawn(async move {
                                tokio::time::sleep(delay).await;
                                if rand::random::<f64>() > loss { let _ = sa.send_to(&data, dst).await; }
                            });
                        }
                    }
                    Err(_) => return,
                }
            }
        });
    }

    std::env::set_var("ACONN_TEST", "1");
    let p = mk_pair("imp", true);
    let key = "k7";

    // prepare B первым — узнаём его реальный порт
    let pb = qprep(&p.b, &p.fsb, &p.ev, key).await;
    let b_loop: SocketAddr = pb["candidates"].as_array().unwrap().iter()
        .map(|v| v.as_str().unwrap()).find(|s| s.starts_with("127.0.0.1")).unwrap().parse().unwrap();
    let pa = qprep(&p.a, &p.fsa, &p.ev, key).await;
    let a_loop: SocketAddr = pa["candidates"].as_array().unwrap().iter()
        .map(|v| v.as_str().unwrap()).find(|s| s.starts_with("127.0.0.1")).unwrap().parse().unwrap();

    // relay: A думает что B на ra_addr, B думает что A на rb_addr? — оба на одном relay? нет:
    // A->B через порт ra_port (делегируем в b_loop); B->A через порт rb_port (делегируем в a_loop)
    let ra = UdpSocket::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
    let rb = UdpSocket::bind("127.0.0.1:0").unwrap().local_addr().unwrap();
    tokio::spawn(relay(ra, rb, b_loop, delay, loss));

    let fa = pa["fp"].as_str().unwrap().to_string();
    let fb = pb["fp"].as_str().unwrap().to_string();
    let (r1, r2) = tokio::join!(
        qconn(&p.a, &p.fsa, &p.ev, key, vec![ra.to_string()], &fb, "client"),
        qconn(&p.b, &p.fsb, &p.ev, key, vec![rb.to_string()], &fa, "server"),
    );
    r1.unwrap(); r2.unwrap();
    p.b.dispatch_async(&p.fsb, &p.ev, "quic.authorize", &json!({"peerKey": key, "fs": true})).await.unwrap();

    let src = p.dir_b.join("i200.bin");
    let want = mk_file(&src, 200 * 1024 * 1024);
    let dl = p.dir_a.join("dl200.bin");
    let r = p.a.dispatch_async(&p.fsa, &p.ev, "quic.download", &json!({
        "peerKey": key, "remotePath": src.to_string_lossy(), "localPath": dl.to_string_lossy(),
    })).await.unwrap();
    let mbps = r["mbps"].as_f64().unwrap();
    println!("QUIC impaired (40ms +0.5% loss) 200MB: {:.1} MB/s", mbps);
    assert_eq!(sha_file(&dl), want, "impaired transfer hash");
    let _ = fs::remove_dir_all(&p.dir_a);
    let _ = fs::remove_dir_all(&p.dir_b);
}
