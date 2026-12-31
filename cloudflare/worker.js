// aConnector: GET /ice (TURN-креды Cloudflare) + GET /signal (ws-релей через Durable Object).
// Протокол /signal — точное зеркало тестового релея (TestHost.cs):
//   -> {op:'register',id}             <- {op:'registered',id} | {op:'taken'}
//   -> {op:'connect',to,meta,cid}     dst <- {op:'conn',peer,meta,cid} | <- {op:'connect-fail',to}
//   -> {op:'msg',to,data,cid}         dst <- {op:'msg',from,data,cid}
//   -> {op:'close',to,cid}            dst <- {op:'closed',peer,cid}

const ID_RE = /^aconn-[A-Za-z0-9-]{1,40}$/;
const MAX_MSG = 64 * 1024;
const RATE_N = 200, RATE_MS = 10000;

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
  if (!origin) return { origin: null, ok: true };
  return { origin, ok: allowed.includes(origin) };
}
function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin || '*',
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
  constructor(ctx, env) { this.ctx = ctx; this.env = env; }

  async fetch(req) {
    if (req.headers.get('Upgrade') !== 'websocket')
      return new Response('websocket only', { status: 400 });
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  att(ws) { return ws.deserializeAttachment() || {}; }
  byId(id, except) {
    for (const s of this.ctx.getWebSockets()) {
      if (s === except) continue;
      try { if (this.att(s).id === id) return s; } catch {}
    }
    return null;
  }
  send(ws, m) { try { ws.send(JSON.stringify(m)); } catch {} }

  async webSocketMessage(ws, message) {
    if (typeof message !== 'string' || message.length > MAX_MSG) return;
    let m; try { m = JSON.parse(message); } catch { return; }
    let a = this.att(ws);
    const now = Date.now();
    a.times = (a.times || []).filter(t => now - t < RATE_MS);
    if (a.times.length >= RATE_N) { ws.close(1008, 'rate limit'); return; }
    a.times.push(now);
    ws.serializeAttachment(a);

    switch (m.op) {
      case 'register': {
        const id = String(m.id || '');
        if (!ID_RE.test(id)) { ws.close(1008, 'bad id'); return; }
        a.id = id;
        ws.serializeAttachment(a);
        if (this.byId(id, ws)) this.send(ws, { op: 'taken' });
        else this.send(ws, { op: 'registered', id });
        break;
      }
      case 'connect': {
        const dst = this.byId(m.to);
        if (dst) this.send(dst, { op: 'conn', peer: a.id, meta: m.meta, cid: m.cid });
        else this.send(ws, { op: 'connect-fail', to: m.to });
        break;
      }
      case 'msg': {
        const dst = this.byId(m.to);
        if (dst) this.send(dst, { op: 'msg', from: a.id, data: m.data, cid: m.cid });
        break;
      }
      case 'close': {
        const dst = this.byId(m.to);
        if (dst) this.send(dst, { op: 'closed', peer: a.id, cid: m.cid });
        break;
      }
    }
  }

  async webSocketClose() {}
  async webSocketError() {}
}
