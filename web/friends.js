// Режим друзей: регистрация 9-значного ID, добавление/подтверждение,
// взаимная проверка ключа при каждом подключении, панель друга.
import { bus, state, log, el, esc, fmtSize, b64u8 } from './common.js';
import { signalRegister, backendKind } from './signal.js';
import { Session } from './rtc.js';
import { ensureId, ensureKeys, myPubKey, signChallenge, verifyChallenge,
         friends, getFriend, addFriend, removeFriend, fmtId } from './identity.js';
import { confirmModal, inputModal, requestView, requestControl } from './remote.js';
import { openChatFor } from './chat.js';
import { requestPres } from './pres.js';
import { avatarEl } from './avatar.js';

const FRIEND_PREFIX = 'aconn-';
let api = null;
let presenceT = null;
const friendSess = new Map(); // friendId -> Session

export async function startFriendMode() {
  await ensureId();
  await ensureKeys();
  await myPubKey();
  el('f-myid').textContent = fmtId(state.myId);
  await registerSelf();
  renderFriends();
  presenceT = setInterval(connectFriends, 20000);
  connectFriends();
}

async function registerSelf() {
  try {
    api = await signalRegister(FRIEND_PREFIX + state.myId);
    api.onConnection = onIncoming;
    state.friendsReady = true;
    log('Мой ID: ' + fmtId(state.myId) + ' (' + backendKind() + ')');
  } catch (e) {
    state.friendsReady = false;
    log('Регистрация ID: ' + e.message, 'err');
  }
}

// ---------- входящие ----------
function onIncoming(conn) {
  const meta = conn.meta || {};
  if (meta.kind === 'frestart') {
    // рестарт через сигналинг: маршрутизация по sid моей сессии у них
    const sess = [...state.sessions.values()].find(s => s.peerSid === meta.sid && !s.closed &&
      (!s.sigPeer || s.sigPeer === conn.peer));
    if (sess) sess.acceptResignal(conn); else try { conn.close(); } catch {}
    return;
  }
  if (meta.kind === 'freq') {
    // запрос в друзья
    const nick = meta.nick || '???';
    const peerId = (conn.peer || '').replace(FRIEND_PREFIX, '');
    confirmModal(`<b>${esc(nick)}</b> (ID ${esc(peerId)}) хочет добавить вас в друзья. Принять?`, ok => {
      if (!ok) { try { conn.close(); } catch {} return; }
      addFriend({ id: peerId, nick, pub: meta.pub });
      answerFriend(conn);
    });
  } else {
    // обычное соединение друга
    answerFriend(conn);
  }
}

async function answerFriend(conn) {
  const s = new Session(true);
  s.mode = 'friend';
  s.sigPeer = conn.peer || null;
  s.resignal = async () => api.connect(FRIEND_PREFIX + (conn.peer || '').replace(FRIEND_PREFIX, ''), { kind: 'frestart', sid: s.sid });
  const onData = async m => {
    try {
      if (m.t === 'offer') {
        const sdp = await s.makeAnswer(m.sdp);
        conn.send({ t: 'answer', sdp });
        setTimeout(() => { try { conn.close(); } catch {} }, 3000);
        bus.emit('friend-session', s);
      }
    } catch (e) { log('friend answer: ' + e.message, 'err'); }
  };
  if (conn.on) conn.on('data', onData); else conn._ondata = onData;
}

// ---------- исходящие ----------
export async function addFriendById(digits) {
  digits = (digits || '').replace(/\D/g, '');
  if (!/^\d{9}$/.test(digits)) { log('ID должен быть 9 цифр.', 'warn'); return; }
  if (digits === state.myId) { log('Это ваш собственный ID.', 'warn'); return; }
  if (!api) { log('Сигнализация не готова.', 'warn'); return; }
  const pub = await myPubKey();
  log('Запрос в друзья → ' + fmtId(digits) + '…');
  const conn = api.connect(FRIEND_PREFIX + digits, { kind: 'freq', nick: state.nick, pub });
  conn.meta = { kind: 'freq' };
  const onData = m => {
    // после принятия друг отвечает offer'ом — answerFriend у него; нам нужно сделать offer? Нет:
    // друг ждёт наш offer. Создаём его сами.
  };
  // Инициатором WebRTC выступает тот, кто попросил в друзья.
  const s = new Session(false);
  s.mode = 'friend';
  s.sigPeer = FRIEND_PREFIX + digits;
  s._pendingFriend = digits; // при hello добавим его ключ себе в друзья
  s.resignal = async () => api.connect(FRIEND_PREFIX + digits, { kind: 'frestart', sid: s.sid });
  (async () => {
    try {
      const sdp = await s.makeOffer();
      const sendOffer = () => conn.send({ t: 'offer', sdp });
      if (conn.on) conn.on('open', sendOffer); else setTimeout(sendOffer, 300);
      const onD = async m => {
        if (m.t === 'answer') {
          await s.acceptAnswer(m.sdp);
          setTimeout(() => { try { conn.close(); } catch {} }, 3000);
        }
      };
      if (conn.on) conn.on('data', onD); else conn._ondata = onD;
      bus.emit('friend-session', s);
    } catch (e) { log('Добавить друга: ' + e.message, 'err'); }
  })();
}

export function connectFriend(f) {
  if (!api || !api._inner) return;
  const cur = friendSess.get(f.id);
  if (cur && cur.connected) return;
  // уже идёт дозвон этому другу (исходящий addFriendById или входящий)
  for (const s of state.sessions.values())
    if (s.mode === 'friend' && (s._pendingFriend === f.id || s.peerKey === f.id)) return;
  const conn = api.connect(FRIEND_PREFIX + f.id, { kind: 'fhello' });
  const s = new Session(false);
  s.mode = 'friend';
  s.sigPeer = FRIEND_PREFIX + f.id;
  s.resignal = async () => api.connect(FRIEND_PREFIX + f.id, { kind: 'frestart', sid: s.sid });
  (async () => {
    try {
      const sdp = await s.makeOffer();
      const sendOffer = () => conn.send({ t: 'offer', sdp });
      if (conn.on) conn.on('open', sendOffer); else setTimeout(sendOffer, 300);
      const onD = async m => { if (m.t === 'answer') { await s.acceptAnswer(m.sdp); setTimeout(() => { try { conn.close(); } catch {} }, 3000); } };
      if (conn.on) conn.on('data', onD); else conn._ondata = onD;
      bus.emit('friend-session', s);
    } catch (e) { /* друг офлайн */ }
  })();
}

export function connectFriends() {
  for (const f of friends()) connectFriend(f);
}

// ---------- проверка ключа при подключении ----------
// Вызывается из app.js при hello друга. m = {myId, pub}
export async function verifyFriend(sess, m) {
  const id = m.myId;
  const f = getFriend(id);
  sess.peerKey = id;
  if (!f && sess._pendingFriend === id) {
    // мы сами попросили его в друзья — сохраняем его ключ из hello
    addFriend({ id, nick: sess.nick || m.nick || id, pub: m.pub });
    sess._pendingFriend = null;
    return verifyFriend(sess, m);
  }
  if (!f) {
    log('Подключение от незнакомого ID ' + id, 'warn');
    return;
  }
  // Обе стороны могут дозвониться друг другу параллельно (добавление в друзья +
  // connectFriends) — в state.sessions окажется две friend-сессии к одному пиру.
  // Оставляем одну и ту же пару на обоих концах: инициатором выступает меньший ID
  // (у большего остаётся polite-сессия), дубль закрываем.
  const dup = [...state.sessions.values()].find(s =>
    s !== sess && s.mode === 'friend' && (s.peerKey === id || s._pendingFriend === id));
  if (dup) {
    const keepPolite = String(state.myId) > String(id);
    const loser = sess.polite === keepPolite ? dup : sess;
    try { loser.close('duplicate'); } catch {}
    if (loser === sess) return;
  }
  friendSess.set(id, sess);
  if (m.pub !== f.pub) {
    sess.close('key mismatch');
    log('ВНИМАНИЕ: ключ ' + (f.nick || id) + ' не совпадает с сохранённым — возможна подмена!', 'err');
    confirmModal(`<b style="color:red">Ключ ${esc(f.nick)} (${esc(id)}) НЕ совпадает с сохранённым.
      Возможна подмена устройства!</b> Соединение разорвано.`, () => {});
    return;
  }
  // взаимная проверка подписью
  const nonce = b64u8(crypto.getRandomValues(new Uint8Array(32)));
  sess._idNonce = nonce;
  sess.ctrl({ t: 'id-challenge', nonce });
}

export async function handleIdCtrl(sess, m) {
  switch (m.t) {
    case 'id-challenge':
      sess.ctrl({ t: 'id-proof', sig: await signChallenge(m.nonce), nonce: m.nonce });
      break;
    case 'id-proof': {
      const f = getFriend(sess.peerKey);
      if (!f) break;
      const ok = await verifyChallenge(f.pub, m.nonce, m.sig);
      if (ok && m.nonce === sess._idNonce) {
        sess.verified = true;
        log(sess.nick + ': личность подтверждена.');
        bus.emit('friend-verified', sess);
      } else if (!ok) {
        log('ВНИМАНИЕ: подпись ' + sess.nick + ' не прошла проверку — возможна подмена!', 'err');
        sess.close('bad signature');
      }
      break;
    }
  }
}

// ---------- UI ----------
export function renderFriends() {
  const box = el('friends-list');
  if (!box) return;
  box.innerHTML = '';
  const list = friends();
  if (!list.length) {
    box.innerHTML = '<p class="hint">Друзей пока нет. Добавьте по 9-значному ID.</p>';
  }
  for (const f of list) {
    const sess = friendSess.get(f.id);
    const online = sess && sess.connected;
    const card = document.createElement('div');
    card.className = 'card friend-card';
    card.innerHTML = `
      <h3>${esc(f.nick)} <span class="hint">${esc(fmtId(f.id))}</span></h3>
      <div class="hint">${sess && sess.recovering ? 'переподключение…' : online ? 'онлайн · ' + (sess.ping != null ? sess.ping + ' мс' : '') + ' · ' + (sess.speed >= 1024 && Date.now() - (sess.speedAt || 0) < 2000 ? fmtSize(sess.speed) + '/с' : '—') : 'офлайн'}</div>
      <div class="row">
        <button class="b-chat">Чат</button>
        <button class="b-file">Файл</button>
        <input type="file" class="fu hidden">
        ${sess && sess.caps.screen ? '<button class="b-view">Экран</button>' : ''}
        ${sess && sess.caps.control ? '<button class="b-ctl">Запросить управление</button>' : ''}
        ${sess && sess.caps.files === 'native' ? '<button class="b-fm">Файлы ПК</button>' : ''}
        ${sess && sess.connected ? '<button class="b-pres">Пульт</button>' : ''}
        <button class="b-del danger">Удалить</button>
      </div>`;
    card.querySelector('h3').prepend(avatarEl(sess ? sess.nick : f.nick, sess ? sess.av : null));
    const q = s => card.querySelector(s);
    if (q('.b-pres')) q('.b-pres').onclick = () => requestPres(sess);
    q('.b-chat').onclick = () => { if (sess) openChatFor(sess); };
    const fu = q('.fu');
    q('.b-file').onclick = () => fu.click();
    fu.onchange = async () => {
      if (!sess || !fu.files[0]) return;
      const { sendFileToPeer } = await import('./files.js');
      sendFileToPeer(sess, fu.files[0].name, new Uint8Array(await fu.files[0].arrayBuffer()));
    };
    if (q('.b-view')) q('.b-view').onclick = () => requestView(sess);
    if (q('.b-ctl')) q('.b-ctl').onclick = () => requestControl(sess);
    if (q('.b-fm')) q('.b-fm').onclick = () => bus.emit('open-fm', sess);
    q('.b-del').onclick = () => {
      confirmModal(`Удалить друга <b>${esc(f.nick)}</b>?`, ok => {
        if (ok) { removeFriend(f.id); const s = friendSess.get(f.id); if (s) s.close('removed'); }
      });
    };
    box.appendChild(card);
  }
}

bus.on('friends-changed', renderFriends);
bus.on('friend-verified', renderFriends);
bus.on('session-connected', s => { if (s.mode === 'friend') renderFriends(); });
// финальный разрыв — переподключаемся сразу, не дожидаясь тика присутствия
const _retry = new Map(); // f.id -> счётчик попыток
function retryFriend(f) {
  const n = (_retry.get(f.id) || 0) + 1;
  _retry.set(f.id, n);
  const wait = Math.min(1000 * Math.pow(2, n - 1), 20000);
  setTimeout(() => {
    const cur = friendSess.get(f.id);
    if (cur && cur.connected) { _retry.delete(f.id); return; }
    if (presenceT != null) connectFriend(f);
  }, wait);
}
bus.on('session-closed', s => {
  renderFriends();
  const f = s.peerKey && getFriend(s.peerKey);
  if (s.mode === 'friend' && f) retryFriend(f);
});
bus.on('session-connected', s => { if (s.peerKey) _retry.delete(s.peerKey); renderFriends(); });
bus.on('session-recovering', () => renderFriends());
bus.on('session-recovered', () => renderFriends());
