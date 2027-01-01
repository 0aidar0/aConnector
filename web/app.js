// Точка входа: главный экран (index.html) и окно комнаты (room.html).
// Общая разводка сообщений, сессии, виджеты — один модуль на обе страницы.
import { bus, state, log, el, esc, fmtSize, detectDevice, isLite, downloadUrl, startParticles, toast } from './common.js';
import { isWebview, isTauri, nativeKind, nativeAvailable, connectHelper, nativePing, callNative, ensureBackend, onNative, openRoom, goHome, indexUrl } from './native.js';
import { Session, nudgeSessions } from './rtc.js';
import { initIce, refreshIce, workerUrl, iceConfig } from './ice.js';
import { createRoom, joinRoom, manualOffer, manualAcceptAnswer, manualAnswer, destroySignaling, backendKind } from './signal.js';
import { initRemote, requestView, requestControl, adminStop, stopScreenAndControl, confirmModal } from './remote.js';
import { initClip, sendMyClip, requestClip, setAutoSync, isAutoSync, getLocalClip } from './clip.js';
import { configureShare, revokeShare, handleFsCtrl, handleFrame, fileShareActive, shareState, useMemoryProvider, sendFileToPeer, readRemote, writeRemote } from './files.js';
import { initFileman, renderPanels, receivedFiles, downloadBlob } from './fileman.js';
import { startFriendMode, addFriendById, connectFriends, verifyFriend, handleIdCtrl, renderFriends } from './friends.js';
import { ensureId } from './identity.js';
import { initChat, openChatFor, renderConvs } from './chat.js';
import { initPres, requestPres, hostStop, stopRemote, remoteActive, hosting } from './pres.js';
import { initProfile, refreshAvatarBtns, openDrawer } from './profile.js';
import { initMirror, requestMirror, stopHosting, mirrorFeed, setFakePhone, getMirrorDebug, showMirrorBanner, demoMirrorView } from './mirror.js';
import { avatarEl, validateAv } from './avatar.js';
import { tryQuic, onQuicHello, authorizeAll, authorizeSess, closeQuic } from './quic.js';

const PAGE = document.body.dataset.page || 'home';
const qs = new URLSearchParams(location.search);

// ссылка index.html?room=CODE ведёт в окно комнаты
if (PAGE === 'home' && qs.get('room')) {
  const p = new URLSearchParams(location.search);
  p.delete('room'); p.set('mode', 'join'); p.set('room', qs.get('room'));
  location.replace('room.html?' + p.toString());
}

// ---------- возможности ----------
function computeCaps() {
  const dev = detectDevice();
  state.device = dev;
  if (nativeAvailable()) {
    if (state.platform === 'android')
      // телефон: файлы через Android-области, экран/управление недоступны,
      // буфер — только пока приложение на переднем плане; умеет показ своего экрана
      return { files: 'none', screen: false, control: false, clip: 'native', quic: true, device: 'phone', mirror: true };
    return { files: 'none', screen: true, control: true, clip: 'native', quic: true, device: dev };
  }
  if (dev === 'phone') return { files: 'none', screen: false, control: false, clip: 'manual', device: dev };
  return {
    files: 'none',
    screen: !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia),
    control: false,
    clip: 'browser',
    device: dev
  };
}

// ---------- ник ----------
function bindNick(id) {
  const n = el(id);
  if (!n) return;
  n.value = state.nick === 'Я' ? '' : state.nick;
  n.onchange = () => { state.nick = n.value.trim() || 'Я'; localStorage.setItem('nick', state.nick); };
}
function nickFrom(id) {
  const n = el(id);
  state.nick = (n && n.value.trim()) || state.nick || 'Я';
  localStorage.setItem('nick', state.nick);
}

// ---------- режимы ----------
function show(id) {
  const ss = el('start-screen'); if (ss) ss.classList.add('hidden');
  for (const p of ['room-create', 'room-join', 'pane-friends', 'pane-admin', 'pane-user']) {
    const n = el(p);
    if (n) n.classList.toggle('hidden', p !== id);
  }
}

// ---------- сессии ----------
function addSession(sess) {
  state.sessions.set(sess.id, sess);
  sess.onctrl = m => dispatchCtrl(sess, m);
  sess.frameHandlers.push((s, f) => handleFrame(s, f));
}
bus.on('session-connected', sess => {
  if (state.role === 'user' && el('u-conn')) {
    el('u-conn').textContent = 'Подключено'; el('u-conn').className = 'pill green';
    toast('Подключено к комнате');
  }
  renderUsers(); renderClipUsers(); renderConvs(); renderPanels();
  if (sess.caps && sess.caps.quic) tryQuic(sess);
  keepAlive();
});
bus.on('transport', sess => {
  if (fileShareActive()) authorizeSess(sess, true);
  renderPanels(); renderUsers();
});
// прогресс QUIC-передач -> индикатор скорости сессии
onNative('quic-progress', d => {
  for (const s of state.sessions.values())
    if (s._quicKey === d.id) { s.speed = d.bps; s.speedAt = Date.now(); bus.emit('session-stats', s); }
});
bus.on('session-closed', (sess, reason) => {
  closeQuic(sess);
  log(sess.nick + ': соединение закрыто' + (reason ? ' (' + reason + ')' : ''), 'warn');
  toast(sess.nick + ': отключился' + (reason ? ' (' + reason + ')' : ''), 'warn');
  state.sessions.delete(sess.id);
  if (state.role === 'user' && el('u-conn')) { el('u-conn').textContent = 'Отключено'; el('u-conn').className = 'pill red'; }
  renderUsers(); renderPanels(); renderClipUsers(); renderConvs();
  keepAlive();
  scheduleRejoin(sess);
});
bus.on('session-stats', () => { renderUsers(); });
bus.on('session-ping', renderUsers);
bus.on('received-files', renderReceived);
bus.on('user-joining', s => addSession(s));
bus.on('manual-session', s => addSession(s));
bus.on('friend-session', s => addSession(s));
bus.on('open-fm', () => { renderPanels(); switchTab((state.role === 'admin' ? 'a' : 'f') + '-files'); });
bus.on('chat-opened', () => {
  const p = state.role === 'admin' ? 'a' : state.role === 'friend' ? 'f' : 'u';
  switchTab(p + '-chat');
});
bus.on('join-fail', msg => log(msg, 'warn'));
bus.on('room-open', code => {
  if (el('room-code')) el('room-code').textContent = code;
  if (el('room-code2')) el('room-code2').textContent = code;
});
bus.on('room-error', e => log('Комната: ' + e.message, 'err'));
bus.on('peer-error', e => log('PeerJS: ' + e.type, 'warn'));
bus.on('connect-fail', id => log('Не удалось подключиться к ' + id, 'warn'));
bus.on('signal-state', s => {
  const d = el('sig-dot');
  if (d) {
    d.className = 'conn-dot' + (s === 'online' ? ' on' : s === 'connecting' ? ' warn' : '');
    d.title = 'сигналинг: ' + s;
  }
});
bus.on('session-recovering', sess => {
  if (state.role === 'user' && el('u-conn')) { el('u-conn').textContent = 'Переподключение…'; el('u-conn').className = 'pill'; }
  renderUsers();
});
bus.on('session-recovered', sess => {
  if (state.role === 'user' && el('u-conn')) { el('u-conn').textContent = 'Подключено'; el('u-conn').className = 'pill green'; }
  toast(sess.nick + ': соединение восстановлено');
  renderUsers();
});

function dispatchCtrl(sess, m) {
  switch (m.t) {
    case 'hello': {
      sess.nick = m.nick || sess.nick;
      sess.caps = m.caps || {};
      if (m.av) sess.av = validateAv(m.av);
      if (m.sid) sess.peerSid = m.sid;
      if (m.myId) sess.peerKey = m.myId;
      renderUsers(); renderPanels(); renderClipUsers(); renderConvs(); renderFriends();
      if (sess.mode === 'friend' && m.myId) verifyFriend(sess, m);
      if (sess.caps.quic) tryQuic(sess);
      return;
    }
    case 'quic-hello':
      onQuicHello(sess, m);
      return;
    case 'id-challenge':
    case 'id-proof':
      handleIdCtrl(sess, m);
      return;
    case 'clip-get':
      getLocalClip().then(c => sess.respond(m.req, c || { kind: 'none', data: '' }))
        .catch(e => sess.respondErr(m.req, e));
      return;
    case 'denied':
      log('Отклонено: ' + (m.path || ''), 'warn');
      return;
  }
  if (state.role !== 'admin') handleFsCtrl(sess, m);
}

// ---------- перенос общих виджетов в активную вкладку ----------
function mount(id, hostId) {
  const host = el(hostId);
  const node = el(id);
  if (host && node && node.parentElement !== host) host.appendChild(node);
  if (node) node.classList.remove('hidden');
}

document.querySelectorAll('.tab').forEach(b => {
  b.onclick = () => switchTab(b.dataset.tab);
});
function switchTab(id) {
  document.querySelectorAll('.tab').forEach(x => x.classList.toggle('active', x.dataset.tab === id));
  const act = document.querySelector('.tab.active');
  if (act) act.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  document.querySelectorAll('.page').forEach(x => x.classList.remove('active'));
  const pg = el('tab-' + id);
  if (pg) pg.classList.add('active');
  const pane = state.role === 'admin' ? 'a' : state.role === 'friend' ? 'f' : 'u';
  if (id === pane + '-chat') { mount('chat-pane', 'chat-host-' + pane); renderConvs(); }
  if (id === pane + '-screens') mount('screens-pane', 'screens-host-' + pane);
  if (id === pane + '-files') { mount('fm-panels', 'fm-host-' + pane); renderPanels(); }
  if (id === 'a-clip') renderClipUsers();
}

// ---------- АДМИН: пользователи ----------
function renderUsers() {
  const box = el('users-list');
  renderReceived();
  if (!box) return;
  box.innerHTML = '';
  for (const sess of state.sessions.values()) {
    if (sess.mode === 'friend') continue;
    const card = document.createElement('div');
    card.className = 'card user-card';
    const canScreen = sess.caps.screen;
    const canControl = sess.caps.control;
    const canFiles = sess.caps.files === 'native' || sess.caps.files === 'mem';
    const c = sess.caps || {};
    const chip = (ic, t, off) => `<span class="chip${off ? ' off' : ''}"><svg><use href="#${ic}"/></svg>${esc(t)}</span>`;
    const dev = c.device === 'phone' ? 'Телефон' : (c.clip === 'native' ? 'ПК' : 'Браузер');
    const speed = sess.speed >= 1024 && Date.now() - (sess.speedAt || 0) < 2000 ? fmtSize(sess.speed) + '/с' : '—';
    card.innerHTML = `
      <h3 title="${esc(sess.nick)}">${esc(sess.nick)}</h3>
      <div class="caps-row">` +
        chip('i-monitor', dev, false) +
        chip('i-folder', 'Файлы: ' + (canFiles ? (c.writable ? 'чтение+запись' : 'чтение') : 'нет'), !canFiles) +
        chip('i-screen', 'Экран', !c.screen) +
        chip('i-mouse', 'Управление', !c.control) +
        chip('i-clipb', 'Буфер', !c.clip) +
        chip(sess.transport === 'quic' ? 'i-bolt' : 'i-link', sess.transport === 'quic' ? 'QUIC' : 'WebRTC', false) +
      `</div>
      <div class="hint">пинг: ${sess.ping == null ? '—' : sess.ping + ' мс'} · ${esc(sess.path)} · ${speed} · полос: ${sess.laneCount}</div>
      <div class="row">
        <button class="b-chat">Чат</button>
        ${canScreen ? '<button class="b-view">Экран</button>' : ''}
        ${canControl ? '<button class="b-ctl">Управление</button>' : ''}
        <button class="b-pres">Пульт</button>
        ${canFiles ? '<button class="b-files">Файлы</button>' : ''}
        <button class="b-kick danger">Отключить</button>
      </div>`;
    card.querySelector('h3').prepend(avatarEl(sess.nick, sess.av));
    const q = sel => card.querySelector(sel);
    q('.b-chat').onclick = () => { openChatFor(sess); switchTab('a-chat'); };
    q('.b-pres').onclick = () => requestPres(sess);
    if (q('.b-view')) q('.b-view').onclick = () => { requestView(sess); switchTab('a-screens'); };
    if (q('.b-ctl')) q('.b-ctl').onclick = () => { requestControl(sess); switchTab('a-screens'); };
    if (q('.b-files')) q('.b-files').onclick = () => { renderPanels(); switchTab('a-files'); };
    q('.b-kick').onclick = () => sess.close('kick');
    box.appendChild(card);
  }
  if (!box.children.length)
    box.innerHTML = '<div class="card"><p class="hint">Пока никого нет. Сообщите код комнаты пользователю.</p></div>';
}

function renderReceived() {
  for (const id of ['received-files', 'received-files-f']) {
    const ul = el(id);
    if (!ul) continue;
    ul.innerHTML = '';
    for (const f of receivedFiles) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(f.blob);
      a.download = f.name;
      a.textContent = f.name + ' (' + fmtSize(f.blob.size) + ')';
      a.title = f.name;
      li.appendChild(document.createTextNode('от ' + f.from + ': '));
      li.appendChild(a);
      ul.appendChild(li);
    }
  }
}

// ---------- АДМИН: буфер ----------
function renderClipUsers() {
  const box = el('clip-users');
  if (!box) return;
  box.innerHTML = '';
  for (const sess of state.sessions.values()) {
    if (!sess.connected || sess.mode === 'friend') continue;
    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `<b title="${esc(sess.nick)}">${esc(sess.nick)}</b><div class="row">
      <button class="c-send">Отправить мой буфер</button>
      <button class="c-get">Получить буфер</button>
      <label><input type="checkbox" class="c-auto"> общий буфер</label></div>`;
    card.querySelector('.c-send').onclick = () => sendMyClip(sess);
    card.querySelector('.c-get').onclick = () => requestClip(sess);
    const auto = card.querySelector('.c-auto');
    auto.checked = isAutoSync(sess);
    auto.onchange = () => setAutoSync(sess, auto.checked);
    box.appendChild(card);
  }
}

// ---------- общий доступ (share-ui) ----------
function updateShareUI() {
  if (!el('share-desc')) return;
  el('share-desc').textContent = fileShareActive()
    ? 'Открыт доступ: ' + shareState.desc
    : 'Доступ к файлам не настроен — собеседник не видит ваши файлы.';
  el('scope-native').classList.toggle('hidden', !nativeAvailable());
  el('scope-lite').classList.toggle('hidden', nativeAvailable());
  el('btn-allow-files').classList.toggle('hidden', fileShareActive() || !nativeAvailable());
  el('btn-revoke-files').classList.toggle('hidden', !fileShareActive());
  el('cap-control-row').classList.toggle('hidden', !nativeAvailable() || state.platform === 'android');
  el('cap-screen-row').classList.toggle('hidden', !state.caps.screen);
  el('clip-auto-row').classList.toggle('hidden', !nativeAvailable());
  refreshAndroidStorage();
}

if (el('scope-mode')) {
  el('scope-mode').onchange = async () => {
    const m = el('scope-mode').value;
    el('scope-drive').classList.toggle('hidden', m !== 'drive');
    el('btn-scope-folder').classList.toggle('hidden', m !== 'folder');
    if (m === 'drive' && nativeAvailable()) {
      const drives = await callNative('fs.drives');
      el('scope-drive').innerHTML = drives.map(d => `<option value="${d.name}">${d.name} ${esc(d.label || '')}</option>`).join('');
    }
  };
  el('btn-scope-folder').onclick = async () => {
    if (!nativeAvailable()) return;
    const r = await callNative('fs.pickFolder');
    if (r.path) el('scope-folder-name').textContent = r.path;
  };
  el('btn-allow-files').onclick = async () => {
    if (!nativeAvailable()) { log('Помощник не подключён.', 'warn'); return; }
    let m = el('scope-mode').value;
    const root = m === 'drive' ? el('scope-drive').value
      : m === 'folder' ? el('scope-folder-name').textContent : '';
    // на Android «Папка» выбирается из списка общих каталогов (значение 'drive')
    if (state.platform === 'android' && m === 'drive') m = 'folder';
    if (m !== 'all' && !root) { log('Сначала выберите диск или папку.', 'warn'); return; }
    const w = el('scope-write').checked;
    const allTxt = state.platform === 'android' ? 'вся память' : 'весь ПК';
    confirmModal(`Собеседник получит доступ: <b>${m === 'all' ? allTxt : esc(root)}</b>,
      ${w ? 'чтение и ЗАПИСЬ' : 'только чтение'}. Разрешить?`, async ok => {
      if (!ok) return;
      await configureShare({ mode: m, root, writable: w });
      updateShareUI();
      announceCaps();
      toast('Доступ к файлам открыт');
    });
  };
  el('btn-revoke-files').onclick = () => { revokeShare(); updateShareUI(); announceCaps(); };
  el('btn-lite-send').onclick = () => el('lite-files').click();
  el('lite-files').onchange = async e => {
    for (const sess of state.sessions.values()) {
      if (!sess.connected) continue;
      for (const f of e.target.files)
        sendFileToPeer(sess, f.name, new Uint8Array(await f.arrayBuffer()));
    }
  };
  el('allow-screen').checked = true;
  el('allow-control').checked = false;
  el('allow-control').onchange = e => { state.caps.control = e.target.checked && nativeAvailable(); announceCaps(); };
  el('allow-screen').onchange = e => { state.caps.screen = e.target.checked; announceCaps(); };
}

// ---------- Android-специфичный UI ----------
function applyPlatformUi() {
  applyAndroidHome();
  if (state.platform !== 'android' || !el('scope-mode')) return;
  el('scope-mode').innerHTML =
    '<option value="all">Вся память</option><option value="drive">Папка</option>';
  if (el('android-storage-row')) el('android-storage-row').classList.remove('hidden');
  if (el('clip-note')) el('clip-note').classList.remove('hidden');
  // телефоном нельзя управлять и его нельзя показывать
  if (el('cap-control-row')) el('cap-control-row').classList.add('hidden');
  if (el('cap-screen-row')) el('cap-screen-row').classList.add('hidden');
  refreshAndroidStorage();
}
async function refreshAndroidStorage() {
  if (state.platform !== 'android' || !nativeAvailable() || !el('android-storage-st')) return;
  try {
    const s = await callNative('android.storage.status');
    if (el('btn-android-storage')) el('btn-android-storage').classList.toggle('hidden', !!s.granted);
    el('android-storage-st').textContent = s.granted
      ? 'Доступ ко всем файлам разрешён'
      : 'Для «Вся память» нужно разрешить доступ ко всем файлам';
  } catch {}
}
if (el('btn-android-storage')) el('btn-android-storage').onclick = () => {
  callNative('android.storage.request').catch(e => log('Настройки: ' + e.message, 'warn'));
};
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { state._hiddenAt = Date.now(); return; }
  refreshAndroidStorage();
  // долго были в фоне — таймеры могли замереть: подталкиваем живые сессии
  if (state._hiddenAt && Date.now() - state._hiddenAt > 10000) nudgeSessions();
  state._hiddenAt = 0;
});
window.addEventListener('online', () => nudgeSessions());
if (navigator.connection && navigator.connection.addEventListener)
  navigator.connection.addEventListener('change', () => nudgeSessions());
bus.on('platform', applyPlatformUi);

// ---------- телефон как пульт: домашние плитки ----------
let tilesFull = false;
function applyAndroidHome() {
  const w = el('atiles-wrap');
  if (!w || PAGE !== 'home') return;
  const isPhone = state.device === 'phone';
  const isApp = isPhone && state.platform === 'android' && nativeAvailable();
  w.classList.toggle('hidden', !isPhone || tilesFull);
  const std = document.querySelector('#start-screen .tiles');
  if (std) std.classList.toggle('hidden', isPhone && !tilesFull);
  el('t-mirror').classList.toggle('hidden', !isApp);
  let back = el('t-back');
  if (isPhone && tilesFull && !back) {
    back = document.createElement('button');
    back.id = 't-back';
    back.className = 'link-btn';
    back.textContent = '◀ Пульт';
    back.onclick = () => { tilesFull = false; applyAndroidHome(); };
    w.parentElement && w.parentElement.appendChild(back);
  }
  if (back) back.classList.toggle('hidden', !(isPhone && tilesFull));
}

function pickSession(cb) {
  const list = [...state.sessions.values()].filter(s => s.connected);
  if (!list.length) { toast('Сначала подключитесь к ПК (Ещё → Друзья)', 'warn'); return; }
  if (list.length === 1) return cb(list[0]);
  confirmModal(
    'К какому устройству?<br>' +
    list.map((s, i) => `<button class="pick-s" data-i="${i}" style="display:block;margin:6px 0">${esc(s.nick)}</button>`).join(''),
    () => {});
  document.querySelectorAll('.modal-back .pick-s').forEach(b => b.onclick = () => {
    const s = list[+b.dataset.i];
    const back = b.closest('.modal-back'); if (back) back.remove();
    cb(s);
  });
}

function wireAndroidTiles() {
  if (!el('atiles-wrap')) return;
  el('t-pres').onclick = () => { nickFrom('nick'); pickSession(requestPres); };
  el('t-ctl').onclick = () => { nickFrom('nick'); pickSession(s => { requestView(s); requestControl(s); }); };
  el('t-mirror').onclick = () => {
    nickFrom('nick');
    pickSession(s => { s.ctrl({ t: 'mirror-offer' }); toast('Запрос показа отправлен на ' + s.nick); });
  };
  el('t-more').onclick = () => el('android-more').classList.remove('hidden');
  el('t-full').onclick = () => { tilesFull = true; applyAndroidHome(); };
  el('amd-close').onclick = () => el('android-more').classList.add('hidden');
  document.querySelectorAll('#android-more .amore-it').forEach(b => b.onclick = () => {
    el('android-more').classList.add('hidden');
    nickFrom('nick');
    const go = b.dataset.go;
    if (go === 'settings') { openSettings(); return; }
    if (go === 'rooms') { tilesFull = true; applyAndroidHome(); return; }
    state.role = 'friend';
    el('btn-friends').click();
    const tab = { files: 'f-files', chat: 'f-chat', friends: 'f-friends' }[go];
    if (tab) { const t = document.querySelector(`[data-tab=${tab}]`); if (t) t.click(); }
  });
}

function announceCaps() {
  state.caps = Object.assign(state.caps, computeCaps(), {
    files: fileShareActive() ? 'native' : 'none',
    writable: fileShareActive() && shareState.writable,
    control: el('allow-control') && el('allow-control').checked && nativeAvailable(),
    screen: !el('allow-screen') || el('allow-screen').checked,
  });
  for (const s of state.sessions.values())
    if (s.connected) s.ctrl({ t: 'hello', nick: state.nick, caps: state.caps });
}

// ---------- drop-overlay ----------
let dragN = 0;
const dropOv = el('drop-overlay');
if (dropOv) {
  window.addEventListener('dragenter', e => { e.preventDefault(); if (state.role === 'admin') { dragN++; dropOv.classList.remove('hidden'); } });
  window.addEventListener('dragleave', () => { if (--dragN <= 0) dropOv.classList.add('hidden'); });
  window.addEventListener('dragover', e => e.preventDefault());
  window.addEventListener('drop', e => { e.preventDefault(); dragN = 0; dropOv.classList.add('hidden'); });
}

// =========================================================================
// ГЛАВНЫЙ ЭКРАН
// =========================================================================
async function bootHome() {
  bindNick('nick');
  await initIce();
  ensureId().then(id => {
    if (el('my-id-start')) el('my-id-start').textContent = id.slice(0,3)+' '+id.slice(3,6)+' '+id.slice(6);
  });

  const kind = await ensureBackend(5000);
  if (kind) {
    if (el('native-badge')) el('native-badge').classList.remove('hidden');
    nativePing();
  } else {
    connectHelper(true).then(ok => { if (ok) { if (el('helper-badge')) el('helper-badge').classList.remove('hidden'); refreshLite(); } });
  }

  wireAndroidTiles();
  applyAndroidHome();
  if (el('btn-friends')) el('btn-friends').onclick = () => {
    nickFrom('nick'); state.role = 'friend';
    show('pane-friends');
    mount('share-ui', 'share-host-f');
    startFriendMode();
  };
  if (el('btn-be-admin')) el('btn-be-admin').onclick = () => { nickFrom('nick'); openRoom('admin'); };
  if (el('btn-be-user')) el('btn-be-user').onclick = () => {
    nickFrom('nick');
    const code = el('join-code').value.trim().toUpperCase();
    openRoom('join', code || null);
  };
  if (el('join-code')) el('join-code').addEventListener('input', e => { e.target.value = e.target.value.toUpperCase(); });
  if (el('btn-copy-id')) el('btn-copy-id').onclick = async () => {
    const id = state.myId || await ensureId();
    try { await navigator.clipboard.writeText(id); toast('ID скопирован'); } catch { toast('Не удалось скопировать', 'warn'); }
  };

  // настройки (открываются из меню профиля)
  bus.on('open-settings', openSettings);
  refreshAvatarBtns();
  // плитка пульта на телефоне: к первому живому соединению
  if (el('btn-pres-tile')) {
    el('btn-pres-tile').classList.toggle('hidden', state.device !== 'phone');
    el('btn-pres-tile').onclick = () => {
      nickFrom('nick');
      const s = [...state.sessions.values()].find(x => x.connected);
      if (s) requestPres(s);
      else toast('Сначала подключитесь к ПК (комната или друг)', 'warn');
    };
  }
  if (el('btn-close-settings')) el('btn-close-settings').onclick = () => el('settings-modal').classList.add('hidden');
  if (el('btn-save-settings')) el('btn-save-settings').onclick = async () => {
    state.settings.particles = el('set-particles').checked;
    state.settings.lanes = Math.min(8, Math.max(1, +el('set-lanes').value || 4));
    localStorage.setItem('set-particles', state.settings.particles ? '1' : '0');
    localStorage.setItem('set-lanes', String(state.settings.lanes));
    localStorage.setItem('turn-url', el('turn-url').value.trim());
    localStorage.setItem('turn-user', el('turn-user').value.trim());
    localStorage.setItem('turn-pass', el('turn-pass').value);
    localStorage.setItem('worker-url', el('worker-url').value.trim());
    localStorage.setItem('turn-only', el('turn-only').checked ? '1' : '0');
    refreshIce(); // новые креды + setConfiguration на живых pc
    if (nativeAvailable()) {
      try {
        const r = await callNative('app.autostart.set', { enabled: el('set-autostart').checked });
        log('Автозапуск: ' + (r.enabled ? 'включён' : 'выключен'));
      } catch (e) { log('Автозапуск: ' + e.message, 'err'); }
    }
    el('settings-modal').classList.add('hidden');
    toast('Настройки сохранены');
  };

  if (el('btn-helper-retry')) el('btn-helper-retry').onclick = () =>
    connectHelper().then(ok => { if (ok) refreshLite(); else { log('Помощник не найден.', 'warn'); toast('Помощник не найден', 'warn'); } });

  // друзья
  if (el('btn-f-add')) el('btn-f-add').onclick = () => { addFriendById(el('f-add-id').value); el('f-add-id').value = ''; };
  if (el('btn-leave-friends')) el('btn-leave-friends').onclick = () => location.reload();
  if (el('btn-clear-log-f')) el('btn-clear-log-f').onclick = () => { el('log-f').innerHTML = ''; };
}

function refreshLite() {
  state.caps = computeCaps();
  if (!el('lite-banner')) return;
  el('lite-banner').classList.toggle('hidden', !isLite());
  const setDl = (id, asset) => {
    const a = el(id); if (!a) return;
    const u = downloadUrl(asset);
    if (u) a.href = u; else a.classList.add('hidden');
  };
  setDl('lite-prog', 'aConnectorSetup.exe');
  setDl('lite-helper', 'aConnectorHelper.exe');
  setDl('lite-apk', 'aConnector.apk');
  if (el('helper-badge')) el('helper-badge').classList.toggle('hidden', nativeKind() !== 'helper');
}
bus.on('native-found', () => { refreshLite(); updateShareUI(); });
bus.on('releases', refreshLite);
bus.on('native-lost', () => { refreshLite(); updateShareUI(); });

function openSettings() {
  el('set-particles').checked = state.settings.particles;
  el('set-lanes').value = state.settings.lanes;
  el('turn-url').value = localStorage.getItem('turn-url') || '';
  el('turn-user').value = localStorage.getItem('turn-user') || '';
  el('worker-url').value = localStorage.getItem('worker-url') || '';
  el('turn-only').checked = localStorage.getItem('turn-only') === '1';
  updateWorkerHint();
  if (state.platform === 'android' && nativeAvailable()) {
    el('battery-row').hidden = false;
    callNative('android.battery.status').then(r => {
      el('battery-row').hidden = !!r.ignoring;
    }).catch(() => {});
  }
  el('set-autostart-row').classList.toggle('hidden', !nativeAvailable() || state.platform === 'android');
  if (nativeAvailable()) callNative('app.autostart.get').then(r => { el('set-autostart').checked = !!r.enabled; }).catch(() => {});
  el('settings-modal').classList.remove('hidden');
}

// в Tauri CSP разрешён только *.workers.dev — честно предупреждаем
function updateWorkerHint() {
  const hint = el('worker-hint');
  if (!hint) return;
  const w = (el('worker-url').value || localStorage.getItem('worker-url') || '').trim();
  let bad = false;
  if (w && isTauri()) {
    try { bad = !/(^|\.)workers\.dev$/i.test(new URL(w).host); } catch { bad = true; }
  }
  hint.classList.toggle('hidden', !bad);
}
if (el('worker-url')) el('worker-url').addEventListener('input', updateWorkerHint);
if (el('btn-battery')) el('btn-battery').onclick = () => {
  callNative('android.battery.request').catch(e => log('Батарея: ' + e.message, 'warn'));
};

// =========================================================================
// ОКНО КОМНАТЫ
// =========================================================================
async function bootRoom() {
  const mode = qs.get('mode') || (qs.get('room') ? 'join' : 'admin');
  bindNick('nick'); bindNick('nick-join');
  await initIce();
  if (el('join-code') && qs.get('room')) el('join-code').value = qs.get('room').toUpperCase().slice(0, 6);
  if (el('join-code')) el('join-code').addEventListener('input', e => { e.target.value = e.target.value.toUpperCase(); });

  const kind = await ensureBackend(5000);
  if (kind) nativePing();
  else connectHelper(true).then(() => updateShareUI());

  if (el('btn-home')) el('btn-home').onclick = () => goHome();

  if (mode === 'admin') {
    state.role = null;
    show('room-create');
    if (el('nick')) el('nick').focus();
  } else {
    show('room-join');
    if (el('join-code')) el('join-code').focus();
  }

  if (el('btn-be-admin')) el('btn-be-admin').onclick = () => {
    nickFrom('nick');
    state.role = 'admin';
    show('pane-admin');
    createRoom(el('room-pass-start').value || null);
  };
  if (el('btn-be-user')) el('btn-be-user').onclick = () => {
    nickFrom('nick-join');
    state.role = 'user';
    show('pane-user');
    mount('share-ui', 'share-host-u');
    const code = el('join-code').value.trim().toUpperCase();
    const pass = el('join-pass').value || null;
    if (code) joinByCode(code, pass);
    else el('u-conn').textContent = 'Введите код комнаты или используйте ручной режим';
  };

  if (el('btn-copy-room')) el('btn-copy-room').onclick = () => navigator.clipboard.writeText(state.roomCode || '');
  if (el('btn-share-link')) el('btn-share-link').onclick = async () => {
    const url = location.origin + '/index.html?room=' + (state.roomCode || '');
    try { await navigator.clipboard.writeText(url); toast('Ссылка скопирована'); }
    catch { const { inputModal } = await import('./remote.js'); inputModal('Скопируйте ссылку:', url); }
  };

  // админ: ручное подключение
  let manualSess = null;
  if (el('btn-manual-offer')) el('btn-manual-offer').onclick = async () => {
    try {
      const r = await manualOffer();
      manualSess = r.session;
      el('manual-out').value = r.code;
      log('Создан код-предложение для нового пользователя.');
    } catch (e) { log('Код: ' + e.message, 'err'); }
  };
  if (el('btn-copy-manual')) el('btn-copy-manual').onclick = () => navigator.clipboard.writeText(el('manual-out').value);
  if (el('btn-manual-accept')) el('btn-manual-accept').onclick = async () => {
    try {
      await manualAcceptAnswer(manualSess, el('manual-in').value);
      log('Код-ответ принят, подключение…');
    } catch (e) { log('Ответ: ' + e.message, 'err'); }
  };

  if (el('btn-leave-admin')) el('btn-leave-admin').onclick = goHome;
  if (el('btn-clear-log')) el('btn-clear-log').onclick = () => { el('log').innerHTML = ''; };
  if (el('btn-disconnect')) el('btn-disconnect').onclick = () => {
    state.roomRejoin = null;
    cancelRejoin();
    for (const s of state.sessions.values()) s.close('user');
    destroySignaling();
    goHome();
  };
  if (el('btn-chat-all')) el('btn-chat-all').onclick = () => {
    const t = el('chat-all-text').value.trim();
    if (!t) return;
    const mid = 'a' + Date.now();
    for (const s of state.sessions.values())
      if (s.connected) s.ctrl({ t: 'chat', mid: mid + s.id, text: t, ts: Date.now() });
    el('chat-all-text').value = '';
    log('Сообщение отправлено всем.');
  };

  // пользователь: ручной режим
  if (el('btn-u-manual')) el('btn-u-manual').onclick = async () => {
    try {
      const r = await manualAnswer(el('u-manual-in').value);
      addSession(r.session);
      el('u-manual-out').value = r.code;
      el('u-manual-in').value = '';
      log('Создан код-ответ — отправьте администратору.');
    } catch (e) { log('Код: ' + e.message, 'err'); }
  };
  if (el('btn-u-copy')) el('btn-u-copy').onclick = () => navigator.clipboard.writeText(el('u-manual-out').value);
}

// Android: держать процесс на связи, пока есть хоть одно живое соединение
function keepAlive() {
  if (state.platform !== 'android' || !nativeAvailable()) return;
  const any = [...state.sessions.values()].some(s => s.connected);
  callNative('android.keepalive.set', { on: any }).catch(() => {});
}

// ---------- пользователь: авто-перевход в комнату ----------
// код + пароль только в памяти; backoff до 20 с, с кнопкой отмены
let rejoinT = null, rejoinN = 0;
function scheduleRejoin(sess) {
  if (state.role !== 'user' || sess.mode !== 'room' || !state.roomRejoin || rejoinT) return;
  if (rejoinT === 'cancelled') return;
  rejoinN++;
  const wait = Math.min(1000 * Math.pow(2, rejoinN - 1), 20000);
  if (el('u-conn')) { el('u-conn').textContent = 'Повторное подключение к комнате…'; el('u-conn').className = 'pill'; }
  if (el('btn-cancel-rejoin')) el('btn-cancel-rejoin').classList.remove('hidden');
  rejoinT = setTimeout(async () => {
    rejoinT = null;
    if (state.role !== 'user' || !state.roomRejoin) return;
    try {
      const s = await joinRoom(state.roomRejoin.code, state.roomRejoin.pass);
      addSession(s);
      cancelRejoin();
      if (el('u-conn')) { el('u-conn').textContent = 'Подключено'; el('u-conn').className = 'pill green'; }
    } catch (e) {
      log('Перевход в комнату: ' + e.message, 'warn');
      rejoinT = null;
      scheduleRejoin({ mode: 'room' });
    }
  }, wait);
}
function cancelRejoin() {
  rejoinN = 0;
  if (rejoinT && rejoinT !== 'cancelled') clearTimeout(rejoinT);
  rejoinT = null;
  if (el('btn-cancel-rejoin')) el('btn-cancel-rejoin').classList.add('hidden');
}
if (el('btn-cancel-rejoin')) el('btn-cancel-rejoin').onclick = () => {
  state.roomRejoin = null;
  rejoinT = 'cancelled';
  setTimeout(() => { rejoinT = null; }, 0);
  cancelRejoin();
  if (el('u-conn')) { el('u-conn').textContent = 'Отключено'; el('u-conn').className = 'pill red'; }
};

async function joinByCode(code, pass) {
  el('u-conn').textContent = 'Подключение…';
  try {
    const sess = await joinRoom(code, pass);
    addSession(sess);
    state.roomRejoin = { code, pass };
    cancelRejoin();
    el('u-conn').textContent = 'Подключение к администратору…';
  } catch (e) {
    el('u-conn').textContent = 'Ошибка: ' + e.message;
    log('Вход в комнату: ' + e.message, 'err');
  }
}

// ---------- init ----------
refreshLite();
initRemote();
initClip();
initFileman();
initChat();
initPres();
initMirror();
initProfile();
updateShareUI();
startParticles();
if (PAGE === 'home') bootHome(); else bootRoom();
if (qs.get('debug') === '1') {
  window.__p2pDebug = { useMemoryProvider, state, bus, callNative, sendFileToPeer,
  initIce, refreshIce, iceConfig, nudgeSessions,
    openChatFor, readRemote, writeRemote, requestView, requestControl, sendMyClip,
    addFriendById, connectFriends, joinByCode, configureShare, toast, openRoom, receivedFiles,
    requestPres, hostStop, stopRemote, remoteActive, hosting, openDrawer, confirmModal,
    requestMirror, stopHosting, mirrorFeed, setFakePhone, getMirrorDebug,
    mirrorBanner: showMirrorBanner, demoMirrorView };
  log('DEBUG режим включён.');
}
