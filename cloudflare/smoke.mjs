// Смоук-тест локального воркера: node smoke.mjs [base]
// Перед запуском: npx wrangler dev (в каталоге cloudflare/)
// Проверяет: /ice CORS 403 для чужого origin, 503 без секретов,
// /signal: register/registered/taken, connect/conn+meta, msg, close/closed.
const base = process.argv[2] || 'http://localhost:8787';
const wsBase = base.replace(/^http/, 'ws');
let failed = 0;
const ok = (cond, name) => { console.log((cond ? 'PASS' : 'FAIL') + ' ' + name); if (!cond) failed++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- /ice ----------
{
  const r1 = await fetch(base + '/ice', { headers: { Origin: 'https://evil.example.com' } });
  ok(r1.status === 403, '/ice: чужой origin -> 403');
  const r2 = await fetch(base + '/ice', { headers: { Origin: 'https://0aidar0.github.io' } });
  ok(r2.status === 503 || r2.status === 200, '/ice: без секретов -> 503 (или 200, если заданы) [получен ' + r2.status + ']');
  ok(r2.headers.get('cache-control') === 'no-store', '/ice: Cache-Control no-store');
  const r3 = await fetch(base + '/ice', { method: 'OPTIONS', headers: { Origin: 'https://0aidar0.github.io' } });
  ok(r3.status === 204, '/ice: OPTIONS -> 204');
}

// ---------- /signal ----------
function client(id) {
  const ws = new WebSocket(wsBase + '/signal');
  const msgs = [];
  const waiters = [];
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    msgs.push(m);
    for (let i = waiters.length - 1; i >= 0; i--)
      if (waiters[i].pred(m)) { waiters[i].res(m); waiters.splice(i, 1); }
  };
  ws.onopen = () => ws.send(JSON.stringify({ op: 'register', id }));
  const wait = (pred, ms = 5000) => new Promise((res, rej) => {
    const got = msgs.find(pred); if (got) return res(got);
    waiters.push({ pred, res });
    setTimeout(() => rej(new Error('timeout')), ms);
  });
  return { ws, msgs, wait, send: o => ws.send(JSON.stringify(o)) };
}

{
  const a = client('aconn-smoke-a'), b = client('aconn-smoke-b');
  const ra = await a.wait(m => m.op === 'registered').catch(() => null);
  ok(ra && ra.id === 'aconn-smoke-a', 'signal: register a -> registered');
  await b.wait(m => m.op === 'registered').catch(() => null);

  const c2 = client('aconn-smoke-a'); // тот же id -> taken
  const taken = await c2.wait(m => m.op === 'taken').catch(() => null);
  ok(!!taken, 'signal: повторный id -> taken');
  c2.ws.close();

  a.send({ op: 'connect', to: 'aconn-smoke-b', meta: { kind: 'test', n: 1 }, cid: 'cid1' });
  const conn = await b.wait(m => m.op === 'conn').catch(() => null);
  ok(conn && conn.peer === 'aconn-smoke-a' && conn.meta && conn.meta.n === 1 && conn.cid === 'cid1', 'signal: connect -> conn (peer+meta+cid)');

  a.send({ op: 'msg', to: 'aconn-smoke-b', data: { t: 'hi' }, cid: 'cid1' });
  const msg = await b.wait(m => m.op === 'msg').catch(() => null);
  ok(msg && msg.from === 'aconn-smoke-a' && msg.data && msg.data.t === 'hi' && msg.cid === 'cid1', 'signal: msg доставлен');

  a.send({ op: 'close', to: 'aconn-smoke-b', cid: 'cid1' });
  const closed = await b.wait(m => m.op === 'closed').catch(() => null);
  ok(closed && closed.peer === 'aconn-smoke-a' && closed.cid === 'cid1', 'signal: close -> closed');

  a.send({ op: 'connect', to: 'aconn-nobody', cid: 'c2' });
  const cf = await a.wait(m => m.op === 'connect-fail').catch(() => null);
  ok(cf && cf.to === 'aconn-nobody', 'signal: нет такого id -> connect-fail');

  a.ws.close(); b.ws.close();
}

console.log(failed === 0 ? 'ВСЕ ПРОВЕРКИ ПРОШЛИ' : 'ПРОВАЛЕНО: ' + failed);
process.exit(failed === 0 ? 0 : 1);
