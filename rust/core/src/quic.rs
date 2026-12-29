//! QUIC-транспорт между нативными узлами (программа/помощник/testnode).
//! Сессия ключуется peerKey-строкой, приходящей из JS. Handshake:
//! quic.prepare -> кандидаты (host ifaddrs + loopback под ACONN_TEST,
//! опционально STUN srflx) + sha256-отпечаток self-signed сертификата.
//! JS обменивает {candidates,fp} по уже аутентифицированному WebRTC ctrl,
//! затем quic.connect делает hole-punch и гонку connect/accept с взаимным
//! пиннингом сертификата по fp.
//! Авторизация: запросы обслуживаются только при quic.authorize(fs:true) от
//! JS И при прохождении FileService::check_path — пиру не доверяем.

use crate::fs::FileService;
use crate::rpc::EventBus;
use futures_util::stream::FuturesUnordered;
use futures_util::StreamExt;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::{SocketAddr, UdpSocket};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::runtime::Handle;

use quinn::crypto::rustls::{QuicClientConfig, QuicServerConfig};
use quinn::rustls::client::danger::{
    HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier,
};
use quinn::rustls::crypto::{verify_tls12_signature, verify_tls13_signature};
use quinn::rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};
use quinn::rustls::{self, DigitallySignedStruct, SignatureScheme};
use quinn::{ClientConfig, Connection, Endpoint, EndpointConfig, ServerConfig, TransportConfig, VarInt};

const ALPN: &[u8] = b"aconn";
const RANGE: u64 = 8 * 1024 * 1024;
const PAR: usize = 8;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const CONN_KEEP_WAIT: Duration = Duration::from_secs(6);
const PUNCH_MS: u64 = 50;

fn sha256(b: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b);
    h.finalize().into()
}
fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{:02x}", x)).collect()
}
fn parse_fp(s: &str) -> Result<[u8; 32], String> {
    let b: Vec<u8> = (0..s.len() / 2)
        .map(|i| u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).map_err(|e| e.to_string()))
        .collect::<Result<_, _>>()?;
    b.try_into().map_err(|_| "bad fp".to_string())
}

// ---------- cert pinning ----------
#[derive(Debug)]
struct PinServer {
    fp: [u8; 32],
    algs: rustls::crypto::WebPkiSupportedAlgorithms,
}
impl ServerCertVerifier for PinServer {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _i: &[CertificateDer<'_>],
        _s: &ServerName<'_>,
        _o: &[u8],
        _t: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        if sha256(end_entity.as_ref()) == self.fp {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(rustls::Error::General("server cert fingerprint mismatch".into()))
        }
    }
    fn verify_tls12_signature(
        &self,
        m: &[u8],
        c: &CertificateDer<'_>,
        d: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(m, c, d, &self.algs)
    }
    fn verify_tls13_signature(
        &self,
        m: &[u8],
        c: &CertificateDer<'_>,
        d: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(m, c, d, &self.algs)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algs.supported_schemes()
    }
}

#[derive(Debug)]
struct PinClient {
    fp: [u8; 32],
    algs: rustls::crypto::WebPkiSupportedAlgorithms,
}
impl rustls::server::danger::ClientCertVerifier for PinClient {
    fn root_hint_subjects(&self) -> &[rustls::DistinguishedName] {
        &[]
    }
    fn verify_client_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _i: &[CertificateDer<'_>],
        _t: UnixTime,
    ) -> Result<rustls::server::danger::ClientCertVerified, rustls::Error> {
        if sha256(end_entity.as_ref()) == self.fp {
            Ok(rustls::server::danger::ClientCertVerified::assertion())
        } else {
            Err(rustls::Error::General("client cert fingerprint mismatch".into()))
        }
    }
    fn verify_tls12_signature(
        &self,
        m: &[u8],
        c: &CertificateDer<'_>,
        d: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(m, c, d, &self.algs)
    }
    fn verify_tls13_signature(
        &self,
        m: &[u8],
        c: &CertificateDer<'_>,
        d: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(m, c, d, &self.algs)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algs.supported_schemes()
    }
    fn offer_client_auth(&self) -> bool {
        true
    }
}

fn self_signed() -> (Vec<u8>, PrivateKeyDer<'static>) {
    let ck = rcgen::generate_simple_self_signed(vec!["aconn".to_string()]).expect("rcgen");
    (
        ck.cert.der().to_vec(),
        PrivateKeyDer::Pkcs8(ck.key_pair.serialize_der().into()),
    )
}

fn transport() -> Arc<TransportConfig> {
    let mut tc = TransportConfig::default();
    tc.max_concurrent_bidi_streams(VarInt::from_u32(256));
    tc.max_concurrent_uni_streams(VarInt::from_u32(256));
    tc.stream_receive_window(VarInt::from_u32(16 * 1024 * 1024));
    tc.receive_window(VarInt::from_u32(64 * 1024 * 1024));
    tc.send_window(64 * 1024 * 1024);
    tc.keep_alive_interval(Some(Duration::from_secs(5)));
    tc.max_idle_timeout(Some(VarInt::from_u32(30_000).into()));
    tc.initial_mtu(1200);
    tc.mtu_discovery_config(Some(Default::default()));
    tc.congestion_controller_factory(Arc::new(quinn::congestion::BbrConfig::default()));
    Arc::new(tc)
}

fn crypto(
    cert_der: &[u8],
    key: &PrivateKeyDer,
    fp: [u8; 32],
) -> Result<(rustls::ClientConfig, rustls::ServerConfig), String> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let algs = provider.signature_verification_algorithms.clone();
    let cert = CertificateDer::from(cert_der.to_vec());
    let key_cloned = |k: &PrivateKeyDer| k.clone_key();

    let mut ctls = rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(PinServer { fp, algs: algs.clone() }))
        .with_client_auth_cert(vec![cert.clone()], key_cloned(key))
        .map_err(|e| e.to_string())?;
    ctls.alpn_protocols = vec![ALPN.to_vec()];

    let mut stls = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_client_cert_verifier(Arc::new(PinClient { fp, algs }))
        .with_single_cert(vec![cert], key_cloned(key))
        .map_err(|e| e.to_string())?;
    stls.alpn_protocols = vec![ALPN.to_vec()];
    Ok((ctls, stls))
}

// ---------- STUN (RFC5389 minimal) ----------
fn stun_srflx(sock: &UdpSocket) -> Option<String> {
    let servers = ["stun.l.google.com:19302", "stun1.l.google.com:19302"];
    let tid: [u8; 12] = rand::random();
    let mut req = [0u8; 20];
    req[0..2].copy_from_slice(&0x0001u16.to_be_bytes());
    req[4..8].copy_from_slice(&0x2112A442u32.to_be_bytes());
    req[8..20].copy_from_slice(&tid);
    sock.set_read_timeout(Some(Duration::from_millis(1500))).ok()?;
    for host in servers {
        let addrs = match std::net::ToSocketAddrs::to_socket_addrs(&host) {
            Ok(a) => a.collect::<Vec<_>>(),
            Err(_) => continue,
        };
        for a in addrs {
            if !a.is_ipv4() {
                continue;
            }
            if sock.send_to(&req, a).is_err() {
                continue;
            }
            let mut buf = [0u8; 1500];
            let (n, _) = match sock.recv_from(&mut buf) {
                Ok(x) => x,
                Err(_) => continue,
            };
            if let Some(sa) = parse_stun_response(&buf[..n], &tid) {
                return Some(sa.to_string());
            }
        }
    }
    None
}

/// Parse XOR-MAPPED-ADDRESS out of a Binding Success response. Testable.
pub fn parse_stun_response(buf: &[u8], tid: &[u8; 12]) -> Option<SocketAddr> {
    if buf.len() < 20 || u16::from_be_bytes([buf[0], buf[1]]) != 0x0101 {
        return None;
    }
    if buf[4..8] != 0x2112A442u32.to_be_bytes() || &buf[8..20] != tid {
        return None;
    }
    let mlen = u16::from_be_bytes([buf[2], buf[3]]) as usize;
    let mut off = 20;
    while off + 4 <= buf.len() && off + 4 <= 20 + mlen {
        let at = u16::from_be_bytes([buf[off], buf[off + 1]]);
        let al = u16::from_be_bytes([buf[off + 2], buf[off + 3]]) as usize;
        let v = &buf[off + 4..];
        if at == 0x0020 && al >= 8 && v.len() >= al {
            let port = u16::from_be_bytes([v[2], v[3]]) ^ 0x2112;
            match v[1] {
                0x01 => {
                    let mut ip = [0u8; 4];
                    for i in 0..4 {
                        ip[i] = v[4 + i] ^ buf[4 + i];
                    }
                    return Some(SocketAddr::from((ip, port)));
                }
                0x02 if al >= 20 => {
                    let mut ip = [0u8; 16];
                    let xk: Vec<u8> = buf[4..20].to_vec();
                    for i in 0..16 {
                        ip[i] = v[4 + i] ^ xk[i];
                    }
                    return Some(SocketAddr::from((ip, port)));
                }
                _ => return None,
            }
        }
        off += 4 + ((al + 3) & !3);
    }
    None
}

fn loopback_ok() -> bool {
    std::env::var("ACONN_TEST").map(|v| v == "1").unwrap_or(false)
}

fn gather_candidates(sock: &UdpSocket) -> Vec<String> {
    let port = sock.local_addr().map(|a| a.port()).unwrap_or(0);
    let mut out = Vec::new();
    if loopback_ok() {
        out.push(format!("127.0.0.1:{}", port));
    }
    if let Ok(ifaces) = if_addrs::get_if_addrs() {
        for i in ifaces {
            let ip = i.addr.ip();
            if ip.is_loopback() {
                continue;
            }
            out.push(format!("{}:{}", ip, port));
        }
    }
    if let Some(s) = stun_srflx(sock) {
        out.push(s);
    }
    out
}

// ---------- session ----------
struct Prepared {
    sock: UdpSocket,
    cert: Vec<u8>,
    key: Vec<u8>,

}

enum QState {
    None,
    Prepared(Prepared),
    Connected { conn: Connection, _ep: Endpoint },
    Failed(String),
    Closed,
}

struct QSess {
    st: Mutex<QState>,
    auth_fs: AtomicBool,
}

pub struct QuicCore {
    sess: Mutex<HashMap<String, Arc<QSess>>>,
    rt: Mutex<Option<Handle>>,
}

impl QuicCore {
    pub fn new() -> Self {
        QuicCore {
            sess: Mutex::new(HashMap::new()),
            rt: Mutex::new(None),
        }
    }
    pub fn set_rt(&self, rt: Handle) {
        *self.rt.lock().unwrap() = Some(rt);
    }
    fn sess_for(&self, key: &str) -> Arc<QSess> {
        self.sess
            .lock()
            .unwrap()
            .entry(key.to_string())
            .or_insert_with(|| {
                Arc::new(QSess {
                    st: Mutex::new(QState::None),
                    auth_fs: AtomicBool::new(false),
                })
            })
            .clone()
    }

    fn get_conn(&self, key: &str) -> Result<Connection, String> {
        let s = self.sess.lock().unwrap().get(key).cloned();
        let s = s.ok_or("no quic session")?;
        let r = match &*s.st.lock().unwrap() {
            QState::Connected { conn, .. } => Ok(conn.clone()),
            QState::Failed(e) => Err(format!("quic failed: {}", e)),
            _ => Err("quic not connected".into()),
        };
        r
    }

    /// sync entry from RpcCore::dispatch — runs on a blocking thread.
    pub fn dispatch(
        self: &Arc<Self>,
        fs: &Arc<FileService>,
        ev: &EventBus,
        op: &str,
        args: &Value,
    ) -> Result<Value, String> {
        let rt = self
            .rt
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| "no tokio runtime".to_string())?;
        rt.block_on(self.dispatch_async(fs, ev, op, args))
    }

    pub async fn dispatch_async(
        self: &Arc<Self>,
        fs: &Arc<FileService>,
        ev: &EventBus,
        op: &str,
        args: &Value,
    ) -> Result<Value, String> {
        let key = args["peerKey"].as_str().unwrap_or("").to_string();
        match op {
            "quic.prepare" => self.op_prepare(&key).await,
            "quic.connect" => self.op_connect(&key, fs, ev, args).await,
            "quic.authorize" => {
                let s = self.sess_for(&key);
                s.auth_fs.store(
                    args["fs"].as_bool().unwrap_or(false),
                    Ordering::SeqCst,
                );
                Ok(json!({"ok": true}))
            }
            "quic.state" => {
                let s = self.sess.lock().unwrap().get(&key).cloned();
                let (state, err) = match s.map(|s| s.st.lock().unwrap().state_str()).unzip() {
                    (Some(x), e) => (x, e),
                    _ => ("none".to_string(), None),
                };
                Ok(json!({"state": state, "error": err}))
            }
            "quic.close" => {
                if let Some(s) = self.sess.lock().unwrap().get(&key).cloned() {
                    let old = std::mem::replace(&mut *s.st.lock().unwrap(), QState::Closed);
                    if let QState::Connected { conn: c, .. } = old {
                        c.close(VarInt::from_u32(0), b"bye");
                    }
                }
                Ok(json!({"ok": true}))
            }
            "quic.download" => {
                let conn = self.get_conn(&key)?;
                let remote = args["remotePath"].as_str().ok_or("remotePath")?.to_string();
                let local = args["localPath"].as_str().ok_or("localPath")?.to_string();
                self.download(&key, &conn, &remote, &local, ev).await
            }
            "quic.upload" => {
                let conn = self.get_conn(&key)?;
                let local = args["localPath"].as_str().ok_or("localPath")?.to_string();
                let remote = args["remotePath"].as_str().ok_or("remotePath")?.to_string();
                self.upload(&key, &conn, &local, &remote, ev).await
            }
            "quic.readToJs" => {
                let conn = self.get_conn(&key)?;
                let remote = args["remotePath"].as_str().ok_or("remotePath")?;
                let off = args["offset"].as_u64().unwrap_or(0);
                let len = args["len"].as_u64().unwrap_or(8 * 1024 * 1024);
                let (data, size) = req_read(&conn, remote, off, len).await?;
                use base64::Engine;
                Ok(json!({
                    "b64": base64::engine::general_purpose::STANDARD.encode(&data),
                    "size": size, "offset": off,
                }))
            }
            "quic.writeFromJs" => {
                let conn = self.get_conn(&key)?;
                let remote = args["remotePath"].as_str().ok_or("remotePath")?;
                let off = args["offset"].as_u64().unwrap_or(0);
                use base64::Engine;
                let data = base64::engine::general_purpose::STANDARD
                    .decode(args["bytes"].as_str().unwrap_or(""))
                    .map_err(|e| e.to_string())?;
                if let Some(sz) = args["size"].as_u64() {
                    req_begin_write(&conn, remote, sz).await?;
                }
                req_write(&conn, remote, off, &data).await
            }
            _ => Err(format!("unknown op: {}", op)),
        }
    }

    async fn op_prepare(&self, key: &str) -> Result<Value, String> {
        let sock = UdpSocket::bind("0.0.0.0:0").map_err(|e| e.to_string())?;
        sock.set_nonblocking(false).map_err(|e| e.to_string())?;
        let candidates = gather_candidates(&sock);
        let (cert, key_der) = self_signed();
        let key_der_bytes = key_der.secret_der().to_vec();
        let fp = hex(&sha256(&cert));
        let s = self.sess_for(key);
        *s.st.lock().unwrap() = QState::Prepared(Prepared {
            sock,
            cert,
            key: key_der_bytes,
        });
        Ok(json!({"candidates": candidates, "fp": fp}))
    }

    async fn op_connect(
        self: &Arc<Self>,
        key: &str,
        fs: &Arc<FileService>,
        ev: &EventBus,
        args: &Value,
    ) -> Result<Value, String> {
        let remote: Vec<SocketAddr> = args["remote"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| v.as_str())
                    .filter_map(|s| s.parse().ok())
                    .collect()
            })
            .or_else(|| {
                args["remoteCandidates"].as_array().map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str())
                        .filter_map(|s| s.parse().ok())
                        .collect()
                })
            })
            .unwrap_or_default();
        if remote.is_empty() {
            return Err("no remote candidates".into());
        }
        let fp = parse_fp(
            args["remoteFp"]
                .as_str()
                .or_else(|| args["fp"].as_str())
                .ok_or("remoteFp")?,
        )?;
        let role = args["role"].as_str().unwrap_or("client").to_string();

        let s = self.sess_for(key);
        let prepared = {
            let mut st = s.st.lock().unwrap();
            match std::mem::replace(&mut *st, QState::Closed) {
                QState::Prepared(p) => {
                    *st = QState::Failed("connecting".into());
                    p
                }
                QState::None => {
                    *st = QState::None;
                    return Err("no quic.prepare".into());
                }
                QState::Connected { conn, _ep } => {                    *st = QState::Connected { conn, _ep };
                    return Ok(json!({"ok": true, "state": "connected"}));
                }
                QState::Failed(e) => {
                    *st = QState::Failed(e.clone());
                    return Err(format!("quic failed: {}", e));
                }
                QState::Closed => {
                    *st = QState::Closed;
                    return Err("closed".into());
                }
            }
        };

        let r = self
            .do_connect(key, s.clone(), prepared, remote, fp, fs.clone(), ev.clone(), &role)
            .await;
        match r {
            Ok(()) => Ok(json!({"ok": true, "state": "connected"})),
            Err(e) => {
                *s.st.lock().unwrap() = QState::Failed(e.clone());
                ev.emit("quic-state", json!({"peerKey": key, "state": "failed", "error": e}));
                Err(e)
            }
        }
    }

    async fn do_connect(        self: &Arc<Self>,        key: &str,        s: Arc<QSess>,        prepared: Prepared,        remote: Vec<SocketAddr>,        fp: [u8; 32],        fs: Arc<FileService>,        ev: EventBus,        role: &str,
    ) -> Result<(), String> {
        let punch_sock = prepared.sock.try_clone().map_err(|e| e.to_string())?;
        let stop = Arc::new(AtomicBool::new(false));
        {
            // hole punch: датаграммы каждые 50 мс до 1.5 с (или до установки)
            let stop2 = stop.clone();
            let rem = remote.clone();
            tokio::spawn(async move {
                let msg = b"aconn-punch";
                for _ in 0..30 {
                    if stop2.load(Ordering::SeqCst) {
                        return;
                    }
                    for a in &rem {
                        let _ = punch_sock.send_to(msg, a);
                    }
                    tokio::time::sleep(Duration::from_millis(PUNCH_MS)).await;
                }
            });
        }

        let (ctls, stls) = crypto(&prepared.cert, &PrivateKeyDer::Pkcs8(
            rustls::pki_types::PrivatePkcs8KeyDer::from(prepared.key.clone()),
        ), fp)?;
        let tc = transport();
        let mut client_cfg =
            ClientConfig::new(Arc::new(QuicClientConfig::try_from(ctls).map_err(|e| e.to_string())?));
        client_cfg.transport_config(tc.clone());
        let mut server_cfg = ServerConfig::with_crypto(Arc::new(
            QuicServerConfig::try_from(stls).map_err(|e| e.to_string())?,
        ));
        server_cfg.transport_config(tc);

        let mut ep = Endpoint::new(
            EndpointConfig::default(),
            Some(server_cfg),
            prepared.sock,
            Arc::new(quinn::TokioRuntime),
        )
        .map_err(|e| e.to_string())?;
        ep.set_default_client_config(client_cfg.clone());

        // ОДНО направление по роли (меньший peer id = client): иначе два
        // параллельных handshake выигрывают несимметрично и вторая сторона
        // держит другое соединение.
        let (tx, mut rx) = tokio::sync::mpsc::channel::<Result<Connection, String>>(16);
        if role != "client" {
            let tx = tx.clone();
            let ep = ep.clone();
            tokio::spawn(async move {
                while let Some(incoming) = ep.accept().await {
                    let tx = tx.clone();
                    tokio::spawn(async move {
                        let conn = match incoming.accept() {
                            Ok(c) => match c.await {
                                Ok(conn) => conn,
                                Err(e) => {
                                    let _ = tx.send(Err(e.to_string())).await;
                                    return;
                                }
                            },
                            Err(e) => {
                                let _ = tx.send(Err(e.to_string())).await;
                                return;
                            }
                        };
                        // клиент держит первый завершённый handshake и метит его
                        // маркером; сервер берёт именно помеченное соединение —
                        // иначе стороны могли бы выбрать разные коннекты.
                        match tokio::time::timeout(CONN_KEEP_WAIT, conn.accept_uni()).await {
                            Ok(Ok(mut r)) => {
                                let mut tag = [0u8; 4];
                                if r.read_exact(&mut tag).await.is_ok() && &tag == b"keep" {
                                    let _ = tx.send(Ok(conn)).await;
                                    return;
                                }
                                conn.close(VarInt::from_u32(0), b"not-picked");
                            }
                            _ => conn.close(VarInt::from_u32(0), b"not-picked"),
                        }
                    });
                }
            });
        }
        if role == "client" {
            for a in &remote {
                let tx = tx.clone();
                let ep = ep.clone();
                let addr = *a;
                tokio::spawn(async move {
                match ep.connect(addr, "aconn") {
                    Ok(c) => match c.await {
                        Ok(conn) => {
                            let _ = tx.send(Ok(conn)).await;
                        }
                        Err(e) => {
                            let _ = tx.send(Err(e.to_string())).await;
                        }
                    },
                    Err(e) => {
                        let _ = tx.send(Err(e.to_string())).await;
                    }
                }
                });
            }
        }

        let deadline = Instant::now() + CONNECT_TIMEOUT;
        let mut last_err = String::new();
        let conn: Connection = loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                stop.store(true, Ordering::SeqCst);
                return Err(format!("quic connect timeout{}", if last_err.is_empty() { "".into() } else { format!(": {}", last_err) }));
            }
            match tokio::time::timeout(left, rx.recv()).await {
                Ok(Some(Ok(c))) => break c,
                Ok(Some(Err(e))) => last_err = e,
                Ok(None) => {
                    stop.store(true, Ordering::SeqCst);
                    return Err("quic connect closed".into());
                }
                Err(_) => {
                    stop.store(true, Ordering::SeqCst);
                    return Err(format!("quic connect timeout{}", if last_err.is_empty() { "".into() } else { format!(": {}", last_err) }));
                }
            }
        };
        stop.store(true, Ordering::SeqCst);

        // пометить выбранное соединение, чтобы сервер держало именно его
        if role == "client" {
            if let Ok(mut w) = conn.open_uni().await {
                if w.write_all(b"keep").await.is_ok() {
                    let _ = w.finish();
                }
            }
        }

        // серверная петля: обслуживаем запросы пира по bidi-стримам
        tokio::spawn(serve_conn(s.clone(), conn.clone(), fs, ev.clone()));
        *s.st.lock().unwrap() = QState::Connected { conn, _ep: ep };
        ev.emit("quic-state", json!({"peerKey": key, "state": "connected"}));
        Ok(())
    }

    // ---------- transfers ----------
    async fn download(
        &self,
        key: &str,
        conn: &Connection,
        remote: &str,
        local: &str,
        ev: &EventBus,
    ) -> Result<Value, String> {
        let (size, _) = req_stat(conn, remote).await?;
        if let Some(parent) = std::path::Path::new(local).parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let f = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(local)
            .map_err(|e| e.to_string())?;
        f.set_len(size).map_err(|e| e.to_string())?;
        drop(f);

        let done = Arc::new(AtomicU64::new(0));
        let t0 = Instant::now();
        let prog = progress_task(ev.clone(), key, done.clone(), size);

        let mut ranges: Vec<u64> = (0..size).step_by(RANGE as usize).collect();
        if size == 0 {
            ranges.clear();
        }
        let mut futs = FuturesUnordered::new();
        let mut it = ranges.iter().peekable();
        let mut errs: Option<String> = None;
        loop {
            while futs.len() < PAR {
                match it.next() {
                    Some(&off) => {
                        let len = (size - off).min(RANGE);
                        futs.push(async move { dl_range(conn, remote, local, off, len).await });
                    }
                    None => break,
                }
            }
            match futs.next().await {
                Some(Ok(n)) => {
                    done.fetch_add(n, Ordering::SeqCst);
                }
                Some(Err(e)) => {
                    errs = Some(e);
                    break;
                }
                None => break,
            }
        }
        prog.abort();
        if let Some(e) = errs {
            return Err(e);
        }
        let secs = t0.elapsed().as_secs_f64().max(0.001);
        let mbps = size as f64 / 1048576.0 / secs;
        ev.emit("quic-progress", json!({"id": key, "done": size, "total": size, "bps": (size as f64 / secs) as u64}));
        Ok(json!({"ok": true, "size": size, "secs": secs, "mbps": mbps}))
    }

    async fn upload(
        &self,
        key: &str,
        conn: &Connection,
        local: &str,
        remote: &str,
        ev: &EventBus,
    ) -> Result<Value, String> {
        let size = std::fs::metadata(local).map_err(|e| e.to_string())?.len();
        req_begin_write(conn, remote, size).await?;

        let done = Arc::new(AtomicU64::new(0));
        let t0 = Instant::now();
        let prog = progress_task(ev.clone(), key, done.clone(), size);

        let mut futs = FuturesUnordered::new();
        let mut offs: Vec<u64> = (0..size).step_by(RANGE as usize).collect();
        if size == 0 {
            offs.clear();
        }
        let mut it = offs.iter().peekable();
        let mut errs: Option<String> = None;
        loop {
            while futs.len() < PAR {
                match it.next() {
                    Some(&off) => {
                        let len = (size - off).min(RANGE);
                        futs.push(async move { ul_range(conn, local, remote, off, len).await });
                    }
                    None => break,
                }
            }
            match futs.next().await {
                Some(Ok(n)) => {
                    done.fetch_add(n, Ordering::SeqCst);
                }
                Some(Err(e)) => {
                    errs = Some(e);
                    break;
                }
                None => break,
            }
        }
        prog.abort();
        if let Some(e) = errs {
            return Err(e);
        }
        let secs = t0.elapsed().as_secs_f64().max(0.001);
        let mbps = size as f64 / 1048576.0 / secs;
        ev.emit("quic-progress", json!({"id": key, "done": size, "total": size, "bps": (size as f64 / secs) as u64}));
        Ok(json!({"ok": true, "size": size, "secs": secs, "mbps": mbps}))
    }
}

impl QState {
    fn state_str(&self) -> (String, Option<String>) {
        match self {
            QState::None => ("none".into(), None),
            QState::Prepared(_) => ("prepared".into(), None),
            QState::Connected { .. } => ("connected".into(), None),
            QState::Failed(e) => ("failed".into(), Some(e.clone())),
            QState::Closed => ("closed".into(), None),
        }
    }
}

fn progress_task(ev: EventBus, key: &str, done: Arc<AtomicU64>, total: u64) -> tokio::task::JoinHandle<()> {
    let key = key.to_string();
    tokio::spawn(async move {
        let mut last = Instant::now();
        let mut prev = 0u64;
        loop {
            tokio::time::sleep(Duration::from_millis(200)).await;
            let d = done.load(Ordering::SeqCst);
            let dt = last.elapsed().as_secs_f64();
            let bps = if dt > 0.0 { ((d - prev) as f64 / dt) as u64 } else { 0 };
            prev = d;
            last = Instant::now();
            ev.emit("quic-progress", json!({"id": key, "done": d, "total": total, "bps": bps}));
            if d >= total {
                return;
            }
        }
    })
}

// ---------- stream protocol ----------
// request:  u32le jsonlen | json {op,...} | (write: payload)
// response: u32le jsonlen | json {ok,size?,error?} | (read: payload)

async fn send_req(
    conn: &Connection,
    req: &Value,
    payload: Option<&[u8]>,
) -> Result<(quinn::SendStream, quinn::RecvStream, Value), String> {
    let (mut send, mut recv) = conn.open_bi().await.map_err(|e| e.to_string())?;
    let js = serde_json::to_vec(req).map_err(|e| e.to_string())?;
    send.write_all(&(js.len() as u32).to_le_bytes())
        .await
        .map_err(|e| e.to_string())?;
    send.write_all(&js).await.map_err(|e| e.to_string())?;
    if let Some(p) = payload {
        send.write_all(p).await.map_err(|e| e.to_string())?;
    }
    send.finish().map_err(|e| e.to_string())?;
    let mut hl = [0u8; 4];
    recv.read_exact(&mut hl).await.map_err(|e| e.to_string())?;
    let hlen = u32::from_le_bytes(hl) as usize;
    if hlen > 4 * 1024 * 1024 {
        return Err("header too big".into());
    }
    let mut hbuf = vec![0u8; hlen];
    recv.read_exact(&mut hbuf).await.map_err(|e| e.to_string())?;
    let hdr: Value = serde_json::from_slice(&hbuf).map_err(|e| e.to_string())?;
    if !hdr["ok"].as_bool().unwrap_or(false) {
        return Err(hdr["error"].as_str().unwrap_or("remote error").to_string());
    }
    Ok((send, recv, hdr))
}

async fn req_stat(conn: &Connection, path: &str) -> Result<(u64, Value), String> {
    let (_s, _r, hdr) = send_req(conn, &json!({"op":"stat","path":path}), None).await?;
    Ok((hdr["size"].as_u64().unwrap_or(0), hdr))
}

async fn req_read(conn: &Connection, path: &str, off: u64, len: u64) -> Result<(Vec<u8>, u64), String> {
    let (_s, mut r, hdr) =
        send_req(conn, &json!({"op":"read","path":path,"offset":off,"len":len}), None).await?;
    let want = hdr["size"].as_u64().unwrap_or(0) as usize;
    let mut buf = vec![0u8; want];
    let mut got = 0usize;
    while got < want {
        match r.read(&mut buf[got..]).await.map_err(|e| e.to_string())? {
            Some(0) | None => break,
            Some(n) => got += n,
        }
    }
    buf.truncate(got);
    let total = hdr["fileSize"].as_u64().unwrap_or(0);
    Ok((buf, total))
}

async fn req_begin_write(conn: &Connection, path: &str, size: u64) -> Result<(), String> {
    send_req(conn, &json!({"op":"begin_write","path":path,"size":size}), None)
        .await
        .map(|_| ())
}

async fn req_write(conn: &Connection, path: &str, off: u64, data: &[u8]) -> Result<Value, String> {
    send_req(
        conn,
        &json!({"op":"write","path":path,"offset":off,"len":data.len()}),
        Some(data),
    )
    .await
    .map(|(_, _, h)| h)
}

async fn dl_range(
    conn: &Connection,
    remote: &str,
    local: &str,
    off: u64,
    len: u64,
) -> Result<u64, String> {
    let (data, _) = req_read(conn, remote, off, len).await?;
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .open(local)
        .map_err(|e| e.to_string())?;
    f.seek(SeekFrom::Start(off)).map_err(|e| e.to_string())?;
    f.write_all(&data).map_err(|e| e.to_string())?;
    Ok(data.len() as u64)
}

async fn ul_range(
    conn: &Connection,
    local: &str,
    remote: &str,
    off: u64,
    len: u64,
) -> Result<u64, String> {
    let mut f = std::fs::File::open(local).map_err(|e| e.to_string())?;
    f.seek(SeekFrom::Start(off)).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; len as usize];
    let mut n = 0usize;
    while n < buf.len() {
        match f.read(&mut buf[n..]) {
            Ok(0) | Err(_) => break,
            Ok(k) => n += k,
        }
    }
    buf.truncate(n);
    req_write(conn, remote, off, &buf).await?;
    Ok(n as u64)
}

// ---------- serving side ----------
async fn serve_conn(sess: Arc<QSess>, conn: Connection, fs: Arc<FileService>, ev: EventBus) {
    loop {
        match conn.accept_bi().await {
            Ok((send, recv)) => {
                let sess = sess.clone();
                let fs = fs.clone();
                tokio::spawn(async move {
                    if let Err(e) = serve_stream(sess, send, recv, fs).await {
                        crate::applog::log(&format!("quic stream: {}", e));
                    }
                });
            }
            Err(e) => {
                ev.emit("quic-state", json!({"state": "closed", "reason": e.to_string()}));
                let mut st = sess.st.lock().unwrap();
                if matches!(*st, QState::Connected { .. }) {
                    *st = QState::Closed;
                }
                return;
            }
        }
    }
}

async fn serve_stream(
    sess: Arc<QSess>,
    mut send: quinn::SendStream,
    mut recv: quinn::RecvStream,
    fs: Arc<FileService>,
) -> Result<(), String> {
    let mut hl = [0u8; 4];
    recv.read_exact(&mut hl).await.map_err(|e| e.to_string())?;
    let hlen = u32::from_le_bytes(hl) as usize;
    if hlen > 4 * 1024 * 1024 {
        return Err("header too big".into());
    }
    let mut hbuf = vec![0u8; hlen];
    recv.read_exact(&mut hbuf).await.map_err(|e| e.to_string())?;
    let req: Value = serde_json::from_slice(&hbuf).map_err(|e| e.to_string())?;
    let op = req["op"].as_str().unwrap_or("");
    let path = req["path"].as_str().unwrap_or("");

    let authorized = sess.auth_fs.load(Ordering::SeqCst);
    match op {
        "stat" | "read" => {
            if !authorized {
                deny(&mut send, "not authorized").await;
                return Ok(());
            }
            let p = match fs.check_path(path, false) {
                Ok(p) => p,
                Err(e) => {
                    deny(&mut send, &e).await;
                    return Ok(());
                }
            };
            let meta = match std::fs::metadata(&p) {
                Ok(m) if m.is_file() => m,
                _ => {
                    deny(&mut send, "not found").await;
                    return Ok(());
                }
            };
            let fsize = meta.len();
            if op == "stat" {
                write_hdr(&mut send, json!({"ok": true, "size": fsize, "fileSize": fsize})).await?;
                let _ = send.finish();
                return Ok(());
            }
            let off = req["offset"].as_u64().unwrap_or(0).min(fsize);
            let len = req["len"].as_u64().unwrap_or(RANGE).min(fsize - off).min(RANGE);
            let mut f = std::fs::File::open(&p).map_err(|e| e.to_string())?;
            f.seek(SeekFrom::Start(off)).map_err(|e| e.to_string())?;
            write_hdr(&mut send, json!({"ok": true, "size": len, "fileSize": fsize})).await?;
            let mut left = len as usize;
            let mut buf = vec![0u8; 1024 * 1024];
            while left > 0 {
                let want = left.min(buf.len());
                let n = match f.read(&mut buf[..want]) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => n,
                };
                send.write_all(&buf[..n]).await.map_err(|e| e.to_string())?;
                left -= n;
            }
            let _ = send.finish();
            Ok(())
        }
        "begin_write" | "write" => {
            if !authorized {
                deny(&mut send, "not authorized").await;
                return Ok(());
            }
            let p = match fs.check_path(path, true) {
                Ok(p) => p,
                Err(e) => {
                    deny(&mut send, &e).await;
                    return Ok(());
                }
            };
            if op == "begin_write" {
                let size = req["size"].as_u64().unwrap_or(0);
                if let Some(par) = p.parent() {
                    let _ = std::fs::create_dir_all(par);
                }
                let r = std::fs::OpenOptions::new()
                    .create(true)
                    .write(true)
                    .truncate(true)
                    .open(&p)
                    .and_then(|f| f.set_len(size));
                match r {
                    Ok(()) => write_hdr(&mut send, json!({"ok": true})).await?,
                    Err(e) => {
                        deny(&mut send, &e.to_string()).await;
                        return Ok(());
                    }
                }
                let _ = send.finish();
                return Ok(());
            }
            // write: payload уже идёт вслед за заголовком
            let off = req["offset"].as_u64().unwrap_or(0);
            let len = req["len"].as_u64().unwrap_or(0) as usize;
            if len > RANGE as usize {
                deny(&mut send, "range too big").await;
                return Ok(());
            }
            let mut f = std::fs::OpenOptions::new()
                .create(true)
                .write(true)
                .open(&p)
                .map_err(|e| e.to_string())?;
            f.seek(SeekFrom::Start(off)).map_err(|e| e.to_string())?;
            let mut left = len;
            let mut buf = vec![0u8; 1024 * 1024];
            while left > 0 {
                let want = left.min(buf.len());
                let n = match recv.read(&mut buf[..want]).await.map_err(|e| e.to_string())? {
                    Some(0) | None => break,
                    Some(n) => n,
                };
                f.write_all(&buf[..n]).map_err(|e| e.to_string())?;
                left -= n;
            }
            if left > 0 {
                deny(&mut send, "short payload").await;
                return Ok(());
            }
            write_hdr(&mut send, json!({"ok": true})).await?;
            let _ = send.finish();
            Ok(())
        }
        _ => {
            deny(&mut send, "unknown op").await;
            Ok(())
        }
    }
}

async fn write_hdr(send: &mut quinn::SendStream, hdr: Value) -> Result<(), String> {
    let js = serde_json::to_vec(&hdr).map_err(|e| e.to_string())?;
    send.write_all(&(js.len() as u32).to_le_bytes()).await.map_err(|e| e.to_string())?;
    send.write_all(&js).await.map_err(|e| e.to_string())?;
    Ok(())
}

async fn deny(send: &mut quinn::SendStream, e: &str) {
    let js = serde_json::to_vec(&json!({"ok": false, "error": e})).unwrap();
    let _ = send.write_all(&(js.len() as u32).to_le_bytes()).await;
    let _ = send.write_all(&js).await;
    let _ = send.finish();
}