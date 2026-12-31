// Сигнализация: адаптеры peerjs (0.peerjs.com) и ws-relay (?signal=ws://...) + ручные коды.
// Режимы: комната админа (6-символьный код) и друзья (9-значный ID, aconn-XXXXXXXXX).
import { bus, state, log, el, b64u8, u8b64, encodeCode, decodeCode } from './common.js';
import { Session } from './rtc.js';
import { workerUrl } from './ice.js';

const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const ROOM_PREFIX = 'aconn-r-';
const FRIEND_PREFIX = 'aconn-';

export function randCode(n) {
  const a = crypto.getRandomValues(new Uint8Array(n));
  let s = '';
  for (let i = 0; i < n; i++) s += CODE_CHARS[a[i] % CODE_CHARS.length];
  return s;
}

// ---------- крипто для пароля комнаты ----------
async function deriveKey(pass, saltB64) {
  const salt = u8b64(saltB64);
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 200000 },
    base, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']);
}
async function hmac(key, nonce) {
  return b64u8(new Uint8Array(await crypto.subtle.sign('HMAC', key, nonce)));
}

// ---------- адаптер сигнализации ----------
// pipe: { send(obj), ondata(cb), onopen(cb), onclose(cb), close(), peer }
// Состояние для UI: state.signalState = 'online' | 'connecting' | 'offline'
function setSignalState(s) {
  if (state.signalState === s) return;
  state.signalState = s;
  bus.emit('signal-state', s);
}

function wsUrl() {
  const q = new URLSearchParams(location.search).get('signal');
  if (q && /^wss?:\/\//.test(q)) return q;
  // ws-релей на воркере: https://x.workers.dev -> wss://x.workers.dev/signal
  const w = workerUrl('signal');
  if (w) return w.replace(/^http/i, 'ws') + '/signal';
  return null;
}
export function backendKind() {
  const u = wsUrl();
  if (!u) return 'peerjs';
  return /\.workers\.dev/.test(u) ? 'worker-relay' : 'ws-relay';
}

// Регистрация своего id с автопереподключением; возвращает фасад {id, onConnection, connect, close}.
// При обрыве внутренний бэкенд пересоздаётся с backoff, регистрация повторяется тем же id;
// открытые pipe'ы получают onclose. 'id занят' сразу после обрыва — добиваем до 60 с.
export function signalRegister(id) {
  return new Promise((resolve, reject) => {
    const api = {
      id,
      onConnection: null,
      _inner: null,
      _stopped: false,
      close() {
        this._stopped = true;
        const i = this._inner; this._inner = null;
        if (i) { i._silent = true; i.close(); }
        setSignalState('offline');
      },
      connect(to, meta) {
        if (!this._inner) throw new Error('signal offline');
        return this._inner.connect(to, meta);
      },
    };
    let attempt = 0, firstDone = false, deadSince = 0;
    const up = () => {
      if (api._stopped) return;
      setSignalState('connecting');
      // onLost передаём синхронно — inner может умереть ещё до resolve
      let inner = null;
      const onLost = () => {
        if (api._inner === inner || inner === null) api._inner = null;
        if (api._stopped) return;
        if (!deadSince) deadSince = Date.now();
        attempt++;
        setTimeout(up, Math.min(attempt * 1000, 15000));
      };
      innerRegister(id, onLost).then(i => {
        inner = i;
        if (api._stopped) { i._silent = true; i.close(); return; }
        api._inner = i;
        i.onConnection = pipe => api.onConnection && api.onConnection(pipe);
        attempt = 0; deadSince = 0;
        setSignalState('online');
        if (!firstDone) { firstDone = true; resolve(api); }
      }).catch(e => {
        if (!firstDone) { reject(e); return; }
        if (/занят/.test(e.message)) {
          if (!deadSince) deadSince = Date.now();
          if (Date.now() - deadSince > 60000) {
            log('Перерегистрация: ID занят и не освобождается', 'err');
            return; // не крутим вечно — сообщили
          }
        }
        attempt++;
        setTimeout(up, Math.min(attempt * 1000, 15000));
      });
    };
    up();
  });
}

// одна попытка регистрации; onLost() при потере транспорта (может сработать до resolve)
function innerRegister(id, onLost) {
  const u = wsUrl();
  return u ? innerRegisterWs(u, id, onLost) : innerRegisterPeer(id, onLost);
}

// ws-relay протокол: -> {op:'register',id} ; <- {op:'conn',peer,meta} входящее;
// -> {op:'connect',to,meta}; -> {op:'msg',to,data}; <- {op:'msg',from,data}; -> {op:'close',to}.
function innerRegisterWs(u, id, onLost) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(u);
    const conns = new Map();
    let dead = false, registered = false;
    // keep-alive: воркер держит живые сокеты (hibernation auto-response ping→pong)
    const pingIv = setInterval(() => { try { ws.send('ping'); } catch {} }, 20000);
    const api = {
      id,
      onConnection: null,
      _silent: false,
      close() { this._silent = true; try { ws.close(); } catch {} killAll(); },
      connect(to, meta) {
        const cid = randCode(8);
        const pipe = mkWsPipe(ws, to, cid);
        conns.set(to + '|' + cid, pipe);
        ws.send(JSON.stringify({ op: 'connect', to, meta, cid }));
        return pipe;
      },
    };
    function killAll() {
      for (const p of conns.values()) { if (p._onclose) try { p._onclose(); } catch {} }
      conns.clear();
    }
    ws.onopen = () => ws.send(JSON.stringify({ op: 'register', id }));
    ws.onclose = () => {
      clearInterval(pingIv);
      if (dead) return;
      dead = true;
      killAll();
      if (!api._silent) onLost();
    };
    ws.onerror = () => {};
    ws.onmessage = e => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.op === 'registered') { registered = true; resolve(api); }
      else if (m.op === 'taken') { dead = true; reject(new Error('id занят')); }
      else if (m.op === 'conn' || m.op === 'msg') {
        const peerId = m.peer || m.from;
        // коннекции различаются cid (как у PeerJS DataConnection), не только peer id
        let pipe = conns.get(peerId + '|' + (m.cid || ''));
        if (!pipe) {
          pipe = mkWsPipe(ws, peerId, m.cid);
          conns.set(peerId + '|' + (m.cid || ''), pipe);
        }
        if (m.op === 'conn') {
          pipe.meta = m.meta;
          if (api.onConnection) setTimeout(() => api.onConnection(pipe), 0);
        }
        if (m.op === 'msg' && pipe._ondata) pipe._ondata(m.data);
      }
      else if (m.op === 'closed') {
        const pipe = conns.get(m.peer + '|' + (m.cid || ''));
        if (pipe && pipe._onclose) pipe._onclose();
      }
      else if (m.op === 'connect-fail') { bus.emit('connect-fail', m.to); }
    };
    function mkWsPipe(ws, peerId, cid) {
      // _ondata может назначаться с задержкой (модалки, offer/answer) —
      // ранние сообщения буферизуем, иначе теряются.
      const pipe = {
        peer: peerId,
        meta: null,
        _cb: null, _q: [],
        get _ondata() { return this._cb; },
        set _ondata(fn) { this._cb = fn; const q = this._q; this._q = []; q.forEach(d => fn(d)); },
        _onclose: null,
        send: d => ws.send(JSON.stringify({ op: 'msg', to: peerId, data: d, cid })),
        close: () => { ws.send(JSON.stringify({ op: 'close', to: peerId, cid })); },
      };
      return pipe;
    }
    setTimeout(() => { if (!dead && !registered) { dead = true; try { ws.close(); } catch {} reject(new Error('ws-relay недоступен')); } }, 10000);
  });
}

function innerRegisterPeer(id, onLost) {
  return new Promise((resolve, reject) => {
    let dead = false, opened = false;
    const api = {
      id,
      onConnection: null,
      _silent: false,
      close() { this._silent = true; try { peer.destroy(); } catch {} },
      connect(to, meta) { return peer.connect(to, { reliable: true, metadata: meta }); },
    };
    const peer = new Peer(id);
    peer.on('open', () => { opened = true; resolve(api); });
    peer.on('connection', conn => {
      conn.on('open', () => {
        conn.meta = conn.metadata;
        if (api.onConnection) api.onConnection(conn);
      });
    });
    peer.on('disconnected', () => { try { peer.reconnect(); } catch {} });
    peer.on('error', e => {
      if (dead) return;
      if (e.type === 'unavailable-id') {
        dead = true;
        try { peer.destroy(); } catch {}
        if (!opened) reject(new Error('id занят'));
        else if (!api._silent) onLost();
      } else if (e.type === 'peer-unavailable') {
        bus.emit('connect-fail', e.message);
      } else if (/network|server-error|socket-error|socket-closed|ssl/.test(e.type)) {
        // транспорт мёртв — фасад пересоздаст Peer с тем же id
        dead = true;
        try { peer.destroy(); } catch {}
        if (!api._silent) onLost();
      } else bus.emit('peer-error', e);
    });
    setTimeout(() => { if (!opened && !dead) { dead = true; try { peer.destroy(); } catch {} reject(new Error('peerjs недоступен')); } }, 15000);
  });
}

// ---------- комната админа ----------
let peer = null;
let roomPassword = null;
let roomSalt = null;
const joinFails = new Map();

export function createRoom(password) {
  roomPassword = password || null;
  roomSalt = crypto.getRandomValues(new Uint8Array(16));
  tryCreate();
}

function tryCreate() {
  const code = randCode(6);
  signalRegister(ROOM_PREFIX + code).then(api => {
    peer = api;
    api.onConnection = conn => setupJoin(conn);
    state.roomCode = code;
    log('Комната создана: ' + code);
    bus.emit('room-open', code);
  }).catch(e => {
    if (/занят/.test(e.message)) { tryCreate(); return; }
    log('Ошибка комнаты: ' + e.message, 'err');
    bus.emit('room-error', e);
  });
}

function setupJoin(conn) {
  // рестарт через сигналинг: маршрутизация по sid сессии пользователя
  if ((conn.meta || {}).kind === 'rrestart') {
    const sess = [...state.sessions.values()].find(s => s.peerSid === conn.meta.sid && !s.closed &&
      (!s.sigPeer || s.sigPeer === conn.peer));
    if (sess) sess.acceptResignal(conn); else try { conn.close(); } catch {}
    return;
  }
  const st = { nonce: null };
  const onData = async m => {
    try {
      if (m.t === 'join') {
        if (roomPassword) {
          st.nonce = crypto.getRandomValues(new Uint8Array(32));
          conn.send({ t: 'challenge', nonce: b64u8(st.nonce), salt: b64u8(roomSalt) });
          st.nick = m.nick;
        } else {
          await acceptJoin(conn, m.nick, st);
        }
      } else if (m.t === 'unlock') {
        const f = joinFails.get(conn.peer) || { count: 0, until: 0 };
        if (Date.now() < f.until) { conn.send({ t: 'lockout', secs: Math.ceil((f.until - Date.now()) / 1000) }); return; }
        const key = await deriveKey(roomPassword, b64u8(roomSalt));
        const ok = (await hmac(key, st.nonce)) === m.hmac;
        st.nonce = null;
        if (ok) {
          joinFails.delete(conn.peer);
          await acceptJoin(conn, st.nick, st);
        } else {
          f.count++;
          if (f.count >= 5) { f.until = Date.now() + 60000; f.count = 0; conn.send({ t: 'lockout', secs: 60 }); }
          else conn.send({ t: 'unlock-fail', left: 5 - f.count });
          joinFails.set(conn.peer, f);
        }
      } else if (m.t === 'answer' && st.session) {
        await st.session.acceptAnswer(m.sdp);
        setTimeout(() => { try { conn.close(); } catch {} }, 3000);
      }
    } catch (e) { log('join: ' + e.message, 'err'); }
  };
  if (conn.on) conn.on('data', onData); else conn._ondata = onData;
}

async function acceptJoin(conn, nick, st) {
  const s = new Session(false);
  s.nick = nick || 'Пользователь';
  s.mode = 'room';
  s.sigPeer = conn.peer || null;
  st.session = s;
  s.resignal = () => peer.connect(conn.peer, { kind: 'rrestart', sid: s.sid });
  const sdp = await s.makeOffer();
  conn.send({ t: 'offer', sdp });
  log('Пользователь подключается: ' + s.nick);
  bus.emit('user-joining', s);
}

export async function manualOffer() {
  const s = new Session(false);
  const sdp = await s.makeOffer();
  bus.emit('manual-session', s);
  return { code: await encodeCode({ v: 2, t: 'offer', sdp }), session: s };
}
export async function manualAcceptAnswer(session, codeText) {
  const data = await decodeCode(codeText);
  if (data.t !== 'answer') throw new Error('Это не код-ответ');
  await session.acceptAnswer(data.sdp);
}

// ---------- пользователь: вход в комнату ----------
export function joinRoom(code, password) {
  return new Promise((resolve, reject) => {
    signalRegister(FRIEND_PREFIX + randCode(8)).then(api => {
      let done = false;
      const st = { session: null };
      const conn = api.connect(ROOM_PREFIX + code.toUpperCase().trim(), { kind: 'room' });
      const onData = async m => {
        try {
          if (m.t === 'challenge') {
            if (!password) { conn.send({ t: 'unlock', hmac: '' }); return; }
            const key = await deriveKey(password, m.salt);
            conn.send({ t: 'unlock', hmac: await hmac(key, u8b64(m.nonce)) });
          } else if (m.t === 'unlock-fail') {
            bus.emit('join-fail', 'Неверный пароль. Осталось попыток: ' + m.left);
          } else if (m.t === 'lockout') {
            bus.emit('join-fail', 'Комната заблокирована на ' + m.secs + ' с.');
          } else if (m.t === 'offer') {
            st.session = new Session(true);
            st.session.mode = 'room';
            st.session.sigPeer = conn.peer || null;
            st.session.resignal = () => api.connect(ROOM_PREFIX + code.toUpperCase().trim(), { kind: 'rrestart', sid: st.session.sid });
            const sdp = await st.session.makeAnswer(m.sdp);
            conn.send({ t: 'answer', sdp });
            setTimeout(() => { try { conn.close(); } catch {} }, 3000);
            if (!done) { done = true; resolve(st.session); }
          }
        } catch (e) { if (!done) { done = true; reject(e); } }
      };
      if (conn.on) conn.on('data', onData); else conn._ondata = onData;
      // join-запрос при открытии pipe (PeerJS: 'open'; ws: сразу)
      const sendJoin = () => conn.send({ t: 'join', nick: state.nick });
      if (conn.on) conn.on('open', sendJoin); else setTimeout(sendJoin, 300);
      setTimeout(() => { if (!done) { done = true; reject(new Error('Комната не найдена. Проверьте код.')); } }, 12000);
    }).catch(reject);
  });
}

export async function manualAnswer(codeText) {
  const data = await decodeCode(codeText);
  if (data.t !== 'offer') throw new Error('Это не код-предложение');
  const s = new Session(true);
  const sdp = await s.makeAnswer(data.sdp);
  return { code: await encodeCode({ v: 2, t: 'answer', sdp }), session: s };
}

export function destroySignaling() {
  try { peer && peer.close(); } catch {}
  peer = null;
}
