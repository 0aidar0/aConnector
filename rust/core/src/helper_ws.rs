//! Helper WS server — port of desktop/HelperWsServer.cs.
//! Serves the same JSON RPC/event protocol on 127.0.0.1:<port>.
//! Security: only approved Origins connect; first connection from a new
//! origin triggers the injected `ask` callback (native dialog). Denials are
//! remembered for the process lifetime; concurrent requests from one origin
//! share a single prompt (single-flight). Approved list persists to
//! %APPDATA%\aConnector\helper.json (or a caller-provided path).

use crate::rpc::RpcCore;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tokio::net::TcpListener;
use tokio::sync::{broadcast, mpsc};
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
use tokio_tungstenite::tungstenite::Message;

pub type AskFn = Arc<dyn Fn(&str) -> bool + Send + Sync>;

pub struct HelperServer {
    pub core: Arc<RpcCore>,
    approved: Mutex<HashSet<String>>,
    denied: Mutex<HashSet<String>>,
    asking: Mutex<HashMap<String, broadcast::Sender<bool>>>,
    store_path: Option<PathBuf>,
    ask: AskFn,
    /// event subscribers (native-ev broadcast)
    clients: Mutex<Vec<mpsc::UnboundedSender<String>>>,
    /// count of ask callbacks invoked (test introspection)
    pub asked: std::sync::atomic::AtomicU64,
}

impl HelperServer {
    pub fn new(core: Arc<RpcCore>, store_path: Option<PathBuf>, ask: AskFn) -> Arc<Self> {
        let mut approved = HashSet::new();
        if let Some(p) = &store_path {
            if let Ok(s) = std::fs::read_to_string(p) {
                if let Ok(v) = serde_json::from_str::<Value>(&s) {
                    if let Some(arr) = v["approved"].as_array() {
                        for o in arr {
                            if let Some(o) = o.as_str() {
                                approved.insert(o.to_string());
                            }
                        }
                    }
                }
            }
        }
        Arc::new(HelperServer {
            core,
            approved: Mutex::new(approved),
            denied: Mutex::new(HashSet::new()),
            asking: Mutex::new(HashMap::new()),
            store_path,
            ask,
            clients: Mutex::new(Vec::new()),
            asked: std::sync::atomic::AtomicU64::new(0),
        })
    }

    fn persist(&self) {
        if let Some(p) = &self.store_path {
            let list: Vec<String> = {
                let g = self.approved.lock().unwrap();
                g.iter().cloned().collect()
            };
            let v = json!({"approved": list});
            if let Some(parent) = p.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let _ = std::fs::write(p, v.to_string());
        }
    }

    /// Revoke an approved origin (tray menu / test). Clears denial memory so
    /// the site can re-ask later.
    pub fn revoke(&self, origin: &str) {
        self.approved.lock().unwrap().remove(origin);
        self.denied.lock().unwrap().remove(origin);
        self.persist();
    }

    /// Directly allow/deny an origin without prompting (test API).
    pub fn set_approval(&self, origin: &str, allow: bool) {
        if allow {
            self.approved.lock().unwrap().insert(origin.to_string());
            self.denied.lock().unwrap().remove(origin);
            self.persist();
        } else {
            self.approved.lock().unwrap().remove(origin);
            self.denied.lock().unwrap().insert(origin.to_string());
            self.persist();
        }
    }

    pub fn approved_list(&self) -> Vec<String> {
        self.approved.lock().unwrap().iter().cloned().collect()
    }

    /// Approve a connection origin. Fast path for remembered answers;
    /// single-flight prompt otherwise.
    async fn approve(&self, origin: &str) -> bool {
        if self.approved.lock().unwrap().contains(origin) {
            return true;
        }
        if self.denied.lock().unwrap().contains(origin) {
            return false;
        }
        enum Act {
            Wait(broadcast::Receiver<bool>),
            First(broadcast::Receiver<bool>),
        }
        let act = {
            let mut asking = self.asking.lock().unwrap();
            match asking.get(origin) {
                Some(tx) => Act::Wait(tx.subscribe()),
                None => {
                    let (tx, rx) = broadcast::channel(1);
                    asking.insert(origin.to_string(), tx);
                    Act::First(rx)
                }
            }
        };
        match act {
            Act::First(rx) => self.run_ask(origin.to_string(), rx).await,
            Act::Wait(mut rx) => rx.recv().await.unwrap_or(false),
        }
    }

    async fn run_ask(&self, origin: String, mut my_rx: broadcast::Receiver<bool>) -> bool {
        let ask = self.ask.clone();
        let origin2 = origin.clone();
        self.asked.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let answer = tokio::task::spawn_blocking(move || ask(&origin2))
            .await
            .unwrap_or(false);
        // record the answer FIRST so a racing requester takes the fast path
        if answer {
            self.approved.lock().unwrap().insert(origin.clone());
            self.persist();
        } else {
            self.denied.lock().unwrap().insert(origin.clone());
        }
        {
            let mut asking = self.asking.lock().unwrap();
            if let Some(tx) = asking.remove(&origin) {
                let _ = tx.send(answer);
            }
        }
        let _ = my_rx.try_recv();
        answer
    }

    /// Broadcast a native event to all connected clients: {ev, data}.
    pub fn broadcast(&self, ev: &str, data: Value) {
        let msg = json!({"ev": ev, "data": data}).to_string();
        let mut clients = self.clients.lock().unwrap();
        clients.retain(|tx| tx.send(msg.clone()).is_ok());
    }

    /// Serve forever on 127.0.0.1:port.
    pub async fn serve(self: &Arc<Self>, port: u16) -> Result<(), String> {
        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        let listener = TcpListener::bind(addr)
            .await
            .map_err(|e| format!("bind {}: {}", addr, e))?;
        crate::applog::log(&format!("helper ws listening on {}", addr));
        loop {
            let (stream, _) = listener.accept().await.map_err(|e| e.to_string())?;
            let srv = self.clone();
            tokio::spawn(async move {
                if let Err(e) = srv.handle_conn(stream).await {
                    crate::applog::log(&format!("helper conn error: {}", e));
                }
            });
        }
    }

    async fn handle_conn(self: &Arc<Self>, stream: tokio::net::TcpStream) -> Result<(), String> {
        // read Origin during handshake
        let origin_cell: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let oc = origin_cell.clone();
        let ws = tokio_tungstenite::accept_hdr_async(
            stream,
            move |req: &Request, resp: Response| {
                let o = req
                    .headers()
                    .get("Origin")
                    .or_else(|| req.headers().get("Sec-WebSocket-Origin"))
                    .and_then(|v| v.to_str().ok())
                    .map(|s| s.to_string());
                *oc.lock().unwrap() = o;
                Ok(resp)
            },
        )
        .await
        .map_err(|e| e.to_string())?;

        let origin = origin_cell.lock().unwrap().clone().unwrap_or_default();
        if origin.is_empty() || !self.approve(&origin).await {
            // close politely — the page shows "helper not found / rejected"
            return Ok(());
        }

        let (mut wtx, mut wrx) = ws.split();
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        self.clients.lock().unwrap().push(tx.clone());

        // writer task
        let tx2 = tx.clone();
        let writer = tokio::spawn(async move {
            while let Some(msg) = rx.recv().await {
                if wtx.send(Message::Text(msg)).await.is_err() {
                    break;
                }
            }
            drop(tx2);
        });

        // reader loop
        while let Some(m) = wrx.next().await {
            match m {
                Ok(Message::Text(text)) => {
                    let srv = self.clone();
                    let txc = tx.clone();
                    // fs.* must not block the event loop; run whole dispatch off-thread
                    tokio::task::spawn_blocking(move || {
                        let resp = srv.core.handle_json(&text);
                        let _ = txc.send(resp);
                    });
                }
                Ok(Message::Close(_)) => break,
                Err(_) => break,
                _ => {}
            }
        }
        writer.abort();
        drop(tx);
        Ok(())
    }
}
