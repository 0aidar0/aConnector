// Сигнализация: адаптеры peerjs (0.peerjs.com) и ws-relay (?signal=ws://...) + ручные коды.
// Режимы: комната админа (6-символьный код) и друзья (9-значный ID, aconn-XXXXXXXXX).
import { bus, state, log, el, b64u8, u8b64, encodeCode, decodeCode } from './common.js';
import { Session } from './rtc.js';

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
function wsUrl() {
  const u = new URLSearchParams(location.search).get('signal');
  return u && u.startsWith('ws://') ? u : null;
}
export function backendKind() { return wsUrl() ? 'ws-relay' : 'peerjs'; }

// Регистрация своего id; возвращает {id, onConnection(cb)}.
// ws-relay протокол: -> {op:'register',id} ; <- {op:'conn',peer,meta} входящее;
// -> {op:'connect',to,meta}; -> {op:'msg',to,data}; <- {op:'msg',from,data}; -> {op:'close',to}.
export function signalRegister(id) {
  return new Promise((resolve, reject) => {
    const u = wsUrl();
    if (u) {
      const ws = new WebSocket(u);
      const conns = new Map();
      const api = {
        id,
        onConnection: null,
        close: () => { try { ws.close(); } catch {} },
      };
      ws.onopen = () => ws.send(JSON.stringify({ op: 'register', id }));
      ws.onerror = () => reject(new Error('ws-relay недоступен'));
      ws.onmessage = e => {
        let m; try { m = JSON.parse(e.data); } catch { return; }
        if (m.op === 'registered') resolve(api);
        else if (m.op === 'taken') { ws.close(); reject(new Error('id занят')); }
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
      api.connect = (to, meta) => {
        const cid = randCode(8);
        const pipe = mkWsPipe(ws, to, cid);
        conns.set(to + '|' + cid, pipe);
        ws.send(JSON.stringify({ op: 'connect', to, meta, cid }));
        return pipe;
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
      return;
    }
    // PeerJS
    const peer = new Peer(id);
    peer.on('open', () => {
      const api = {
        id,
        onConnection: null,
        close: () => { try { peer.destroy(); } catch {} },
        connect: (to, meta) => peer.connect(to, { reliable: true, metadata: meta }),
      };
      peer.on('connection', conn => {
        if (api.onConnection) {
          conn.on('open', () => { conn.meta = conn.metadata; api.onConnection(conn); });
        }
      });
      peer.on('error', e => {
        if (e.type === 'unavailable-id') reject(new Error('id занят'));
        else bus.emit('peer-error', e);
      });
      resolve(api);
    });
    peer.on('error', e => { if (e.type === 'unavailable-id') reject(new Error('id занят')); });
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
  st.session = s;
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
