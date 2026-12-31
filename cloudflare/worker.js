// aConnector: GET /ice (TURN-креды Cloudflare) + GET /signal (ws-релей через Durable Object).
// Протокол /signal — точное зеркало тестового релея (TestHost.cs):
//   -> {op:'register',id}             <- {op:'registered',id} | {op:'taken'}
//   -> {op:'connect',to,meta,cid}     dst <- {op:'conn',peer,meta,cid} | <- {op:'connect-fail',to}
//   -> {op:'msg',to,data,cid}         dst <- {op:'msg',from,data,cid}
//   -> {op:'close',to,cid}            dst <- {op:'closed',peer,cid}
//   -> 'ping' (текст)                 <- 'pong'  (auto-response для hibernation)

const ID_RE = /^aconn-[A-Za-z0-9-]{1,40}$/;
const MAX_MSG = 64 * 1024;
const RATE_N = 200, RATE_MS = 10000;
const STALE_MS = 45000; // сокет без pong дольше 45 с — id можно забрать

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/ice') return handleIce(req, env);
    if (url.pathname === '/signal') return handleSignal(req, env);
    return new Response('aConnector relay', { status: 200 });
  },
};

// ---------- /ice ----------
function corsCheck(req, env) {
  const origin = req.headers.get('Origin');
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!origin) return { origin: null, ok: false };           // без Origin — сразу 403
  return { origin, ok: allowed.includes(origin) };
}
function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin || 'null',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Cache-Control': 'no-store',
  };
}
function json(obj, status, origin) {
  return new Response(JSON.stringify(obj), {
    status, headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) },
  });
}

async function handleIce(req, env) {
  const c = corsCheck(req, env);
  if (req.method === 'OPTIONS')
    return new Response(null, { status: c.ok ? 204 : 403, headers: corsHeaders(c.ok ? c.origin : null) });
  if (!c.ok) return json({ error: 'forbidden origin' }, 403, null);
  if (req.method !== 'GET') return json({ error: 'method not allowed' }, 405, c.origin);
  // rate limit по IP (биндинг может отсутствовать в старом wrangler dev — пропускаем)
  try {
    if (env.ICE_RL && env.ICE_RL.limit) {
      const r = await env.ICE_RL.limit({ key: req.headers.get('CF-Connecting-IP') || 'anon' });
      if (r && r.success === false) return json({ error: 'rate limit' }, 429, c.origin);
    }
  } catch {}
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN)
    return json({ error: 'TURN secrets not configured' }, 503, c.origin);
  try {
    const r = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate-ice-servers`,
      {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + env.TURN_KEY_API_TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl: 14400 }),
      });
    if (!r.ok) return json({ error: 'cloudflare ' + r.status }, 502, c.origin);
    const j = await r.json();
    return json({ iceServers: j.iceServers, ttl: 14400 }, 200, c.origin);
  } catch {
    return json({ error: 'turn fetch failed' }, 502, c.origin);
  }
}

// ---------- /signal ----------
async function handleSignal(req, env) {
  if (req.headers.get('Upgrade') !== 'websocket')
    return new Response('websocket only', { status: 426 });
  return env.RELAY.get(env.RELAY.idFromName('global')).fetch(req);
}

export class Relay {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env;
    // авто-ответ ping→pong: живые сокеты сами подают признаки жизни в hibernation
    try { this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong')); } catch {}
  }

  async fetch(req) {
    if (req.headers.get('Upgrade') !== 'websocket')
      return new Response('websocket only', { status: 400 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    try { server.serializeAttachment({ t0: Date.now(), rl: null, id: null }); } catch {}
    return new Response(null, { status: 101, webSocket: client });
  }

  att(ws) { try { return ws.deserializeAttachment() || {}; } catch { return {}; } }
  byId(id, except) {
    for (const s of this.ctx.getWebSockets()) {   // getWebSockets не возвращает закрытые
      if (s === except) continue;
      if (this.att(s).id === id) return s;
    }
    return null;
  }
  lastSeen(ws) {
    try {
      const t = this.ctx.getWebSocketAutoResponseTimestamp
        ? this.ctx.getWebSocketAutoResponseTimestamp(ws) : null;
      if (t) return t.getTime ? t.getTime() : +t;
    } catch {}
    return this.att(ws).t0 || 0;
  }
  send(ws, m) { try { ws.send(JSON.stringify(m)); } catch {} }

  async webSocketMessage(ws, message) {
    // keep-alive: текстовый 'ping' (если auto-response не сработал — отвечаем сами)
    if (message === 'ping') { try { ws.send('pong'); } catch {} return; }
    if (typeof message !== 'string' || message.length > MAX_MSG) return;
    let m; try { m = JSON.parse(message); } catch { return; }
    const a = this.att(ws);
    const now = Date.now();
    // фиксированное окно: attachment остаётся маленьким (лимит 2 КБ)
    let rl = a.rl;
    if (!rl || now - rl.w >= RATE_MS) rl = { w: now, n: 0 };
    if (++rl.n > RATE_N) { ws.close(1008, 'rate limit'); return; }
    a.rl = rl;
    ws.serializeAttachment(a);

    switch (m.op) {
      case 'register': {
        const id = String(m.id || '');
        if (!ID_RE.test(id)) { ws.close(1008, 'bad id'); return; }
        const old = this.byId(id, ws);
        if (old) {
          // старый держатель молчит >45 с — id отдаём новому
          if (now - this.lastSeen(old) > STALE_MS) {
            try { old.close(1000, 'replaced'); } catch {}
          } else {
            this.send(ws, { op: 'taken' });
            return;
          }
        }
        a.id = id;                                    // id ставим только при выдаче
        ws.serializeAttachment(a);
        this.send(ws, { op: 'registered', id });
        break;
      }
      case 'connect': {
        if (!a.id) return;
        const dst = this.byId(m.to);
        if (dst) this.send(dst, { op: 'conn', peer: a.id, meta: m.meta, cid: m.cid });
        else this.send(ws, { op: 'connect-fail', to: m.to });
        break;
      }
      case 'msg': {
        if (!a.id) return;
        const dst = this.byId(m.to);
        if (dst) this.send(dst, { op: 'msg', from: a.id, data: m.data, cid: m.cid });
        break;
      }
      case 'close': {
        if (!a.id) return;
        const dst = this.byId(m.to);
        if (dst) this.send(dst, { op: 'closed', peer: a.id, cid: m.cid });
        break;
      }
    }
  }

  async webSocketClose() {}
  async webSocketError() {}
}
