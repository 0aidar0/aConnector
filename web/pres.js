// Пульт презентации: remote -> host (pres-req/ok/deny/end/key/state/monitor),
// указка по ненадёжному каналу 'input' ({t:'pp',x,y,on,mode}).
// Host = нативная программа (pres.* rpc, белый список клавиш на бэкенде).
import { bus, state, log, el, esc, toast } from './common.js';
import { nativeAvailable, nativeKind, callNative, onNative } from './native.js';
import { confirmModal, requestView } from './remote.js';

export const PRES_KEYS = ['next', 'prev', 'first', 'last', 'start', 'start_here', 'end', 'black', 'white'];

let hostSess = null;   // я — хост: какой сессии разрешён пульт
let hostPending = false; // идёт диалог согласия — новые pres-req отклоняем
let remote = null;     // я — пульт: {sess}
let wakeLock = null;

export function initPres() {
  bus.on('ctrl', onCtrl);
  bus.on('remote-input', onRemoteInput);
  bus.on('session-closed', s => {
    if (hostSess === s) hostStop('соединение закрыто');
    if (remote && remote.sess === s) remoteEnd(s, 'соединение закрыто');
  });
  bus.on('session-recovered', s => {
    // armed переживает восстановление — ничего не делаем, баннер остаётся
    if (hostSess === s) showPresBanner(s);
  });
  // изменения состояния показа -> пульту
  onNative('pres-state', d => {
    if (hostSess && hostSess.connected)
      hostSess.ctrl(Object.assign({ t: 'pres-state' }, d));
  });
  onNative('pres-disarmed', () => hostStop('отключено'));
  // кнопки громкости на Android листают слайды, пока панель пульта открыта
  onNative('android-key', m => {
    if (!remote || !remote.open) return;
    const p = el('pres-panel');
    if (!p || p.classList.contains('hidden')) return;
    sendKey(m.key === 'up' ? 'prev' : 'next');
  });
  if (el('btn-pres-stop')) el('btn-pres-stop').onclick = () => hostStop('остановлено');
}

function volkeys(on) {
  if (state.platform === 'android' && nativeAvailable())
    callNative('android.volkeys.set', { on }).catch(() => {});
}

function onCtrl(sess, m) {
  switch (m.t) {
    case 'pres-req': return hostReq(sess);
    case 'pres-key': return hostKey(sess, m.k);
    case 'pres-monitor':
      if (hostSess === sess) callNative('pres.monitor', { index: m.i | 0 }).catch(() => {});
      return;
    case 'pres-ok': return remoteOk(sess);
    case 'pres-deny': return remoteDeny(sess, m.reason);
    case 'pres-end':
      if (hostSess === sess) return hostStop(m.reason || 'пульт отключился');
      return remoteEnd(sess, m.reason);
    case 'pres-state': return remoteState(sess, m);
  }
}

function onRemoteInput(sess, m) {
  if (m.t !== 'pp') return;
  if (hostSess !== sess) return;
  callNative('pres.pointer', {
    x: m.x, y: m.y, on: m.on !== false, mode: m.mode === 'spot' ? 'spot' : 'dot',
  }).catch(() => {});
}

// ============================ ХОСТ ============================
async function hostReq(sess) {
  if (hostSess || remote || hostPending) {
    sess.ctrl({ t: 'pres-deny', reason: 'пульт уже занят' });
    return;
  }
  if (!nativeAvailable()) {
    sess.ctrl({ t: 'pres-deny', reason: 'нужна программа aConnector' });
    return;
  }
  hostPending = true;
  try {
  // одно подтверждение: на Windows — нативное yes_no в pres.arm;
  // в окружении webview (старый хост без диалога) — веб-модал.
  let ok;
  if (nativeKind() === 'webview') {
    ok = await new Promise(res => confirmModal(
      `<b>${esc(sess.nick)}</b> хочет управлять презентацией: только листание слайдов
       и указка. Мышь и клавиатура недоступны. Разрешить?`, res));
    if (!ok) { sess.ctrl({ t: 'pres-deny', reason: 'отклонено' }); return; }
  }
  const r = await callNative('pres.arm', { nick: sess.nick }).catch(() => ({ ok: false }));
  ok = !!r.ok;
  if (!ok) { sess.ctrl({ t: 'pres-deny', reason: 'отклонено' }); return; }
  hostSess = sess;
  sess.ctrl({ t: 'pres-ok' });
  showPresBanner(sess);
  log('Пульт презентации активен: ' + sess.nick, 'warn');
  // текущее состояние — сразу
  callNative('pres.state').then(st => {
    if (st && st.armed && hostSess === sess)
      sess.ctrl(Object.assign({ t: 'pres-state' }, st));
  }).catch(() => {});
  } finally { hostPending = false; }
}

function hostKey(sess, k) {
  if (hostSess !== sess) return;
  if (!PRES_KEYS.includes(k)) return; // дубль-страховка; белый список — на бэкенде
  callNative('pres.key', { k }).catch(() => {});
}

function showPresBanner(sess) {
  const b = el('pres-banner');
  if (!b) return;
  el('pres-banner-nick').textContent = sess.nick;
  b.classList.remove('hidden');
}

export function hostStop(reason) {
  const s = hostSess;
  hostSess = null;
  if (s && s.connected) s.ctrl({ t: 'pres-end', reason });
  callNative('pres.disarm').catch(() => {});
  const b = el('pres-banner');
  if (b) b.classList.add('hidden');
  if (reason) log('Пульт презентации остановлен: ' + reason);
}

export function hosting() { return hostSess; }

// ============================ ПУЛЬТ ============================
export function requestPres(sess) {
  if (!sess || !sess.connected) { toast('Нет соединения', 'warn'); return; }
  if (remote) { openPanel(); return; }
  remote = { sess, st: null, t0: Date.now(), paused: false, acc: 0 };
  sess.ctrl({ t: 'pres-req' });
  // таймаут ответа
  remote.timeout = setTimeout(() => {
    if (remote && remote.sess === sess && !remote.open) {
      remote = null;
      toast('Пульт: нет ответа', 'warn');
    }
  }, 8000);
}

function remoteOk(sess) {
  if (!remote || remote.sess !== sess) return;
  clearTimeout(remote.timeout);
  remote.open = true;
  openPanel();
  toast('Пульт подключён');
  if (navigator.vibrate) navigator.vibrate(15);
}

function remoteDeny(sess, reason) {
  if (!remote || remote.sess !== sess) return;
  clearTimeout(remote.timeout);
  remote = null;
  toast('Пульт отклонён: ' + (reason || ''), 'warn');
}

function remoteEnd(sess, reason) {
  if (!remote || remote.sess !== sess) return;
  clearTimeout(remote.timeout);
  remote = null;
  closePanel();
  toast('Пульт завершён' + (reason ? ': ' + reason : ''), 'warn');
}

function remoteState(sess, m) {
  if (!remote || remote.sess !== sess) return;
  const prev = remote.st;
  remote.st = m;
  if (m.slide && prev && prev.slide !== m.slide && navigator.vibrate) navigator.vibrate(15);
  renderPanel();
}

export function stopRemote() {
  const r = remote;
  remote = null;
  closePanel();
  if (r && r.sess.connected) r.sess.ctrl({ t: 'pres-end' });
}

export function remoteActive() { return remote && remote.open; }

// ---------- отправка ----------
function sendKey(k) {
  if (remote && remote.sess.connected) remote.sess.ctrl({ t: 'pres-key', k });
}
function sendPointer(x, y, on, mode) {
  if (remote && remote.sess.connected)
    remote.sess.inputSend({ t: 'pp', x, y, on, mode }, false);
}

// ---------- панель ----------
const NOTE_FONT_KEY = 'pres-notes-font';

function openPanel() {
  let p = el('pres-panel');
  if (p) { p.classList.remove('hidden'); volkeys(true); return; }
  p = document.createElement('div');
  p.id = 'pres-panel';
  p.innerHTML = `
    <div class="pres-top">
      <button id="pres-timer" class="pres-timer" title="тап — пауза, удержание — сброс">00:00</button>
      <b id="pres-nums">— / —</b>
      <span id="pres-clock"></span>
      <button id="pres-close" title="Свернуть">✕</button>
    </div>
    <div class="pres-title" id="pres-title">Пульт презентации</div>
    <div class="pres-slide" id="pres-slide">
      <img id="pres-cur" class="hidden" alt="">
      <div id="pres-no-thumb" class="hint">слайд появится здесь</div>
      <button id="pres-view" class="hidden">Экран ПК</button>
    </div>
    <div class="pres-notes-row">
      <div class="pres-notes-head">
        <span class="hint">Заметки</span>
        <span><button id="pres-font-minus">A−</button><button id="pres-font-plus">A+</button></span>
        <img id="pres-next-thumb" class="hidden" alt="" title="Следующий слайд">
      </div>
      <div id="pres-notes" class="pres-notes"></div>
    </div>
    <div class="pres-pad hidden" id="pres-pad">
      <div class="hint">Указка: удерживайте и ведите</div>
      <div id="pres-touch" class="pres-touch"></div>
      <div class="row">
        <label>Чувствит. <input type="range" id="pres-sens" min="20" max="200" value="100"></label>
        <select id="pres-mode"><option value="dot">Точка</option><option value="spot">Прожектор</option></select>
        <button id="pres-gyro">Гироскоп</button>
      </div>
    </div>
    <div class="pres-bottom">
      <button id="pres-pointer">Указка</button>
      <button id="pres-prev" class="big">◀</button>
      <button id="pres-black">Экран</button>
      <button id="pres-next" class="big">▶</button>
      <button id="pres-end" class="danger">Стоп</button>
    </div>`;
  document.body.appendChild(p);
  wirePanel(p);
  renderPanel();
  lockScreen();
  volkeys(true);
}

function wirePanel(p) {
  const q = s => p.querySelector(s);
  q('#pres-close').onclick = () => { p.classList.add('hidden'); releaseScreen(); volkeys(false); };
  q('#pres-end').onclick = () => stopRemote();
  q('#pres-next').onclick = () => sendKey('next');
  q('#pres-prev').onclick = () => sendKey('prev');
  q('#pres-black').onclick = () => sendKey('black');
  q('#pres-view').onclick = () => { if (remote) requestView(remote.sess); };
  // свайп по области слайда
  let sx = null;
  const slide = q('#pres-slide');
  slide.style.touchAction = 'pan-y';
  slide.ontouchstart = e => { sx = e.touches[0].clientX; };
  slide.ontouchend = e => {
    if (sx == null) return;
    const dx = e.changedTouches[0].clientX - sx; sx = null;
    if (dx < -40) sendKey('next'); else if (dx > 40) sendKey('prev');
  };
  // таймер: тап — пауза, удержание — сброс
  let pressT = null, long = false;
  const timer = q('#pres-timer');
  timer.onpointerdown = () => {
    long = false;
    pressT = setTimeout(() => {
      if (remote) { remote.t0 = Date.now(); remote._pausedAt = remote.paused ? Date.now() : 0; }
      long = true;
    }, 700);
  };
  timer.onpointerup = () => {
    clearTimeout(pressT);
    if (!long && remote) {
      if (remote.paused) { remote.t0 += Date.now() - remote._pausedAt; remote._pausedAt = 0; remote.paused = false; }
      else { remote.paused = true; remote._pausedAt = Date.now(); }
    }
  };
  // заметки: размер шрифта
  let fs = +localStorage.getItem(NOTE_FONT_KEY) || 15;
  const applyFs = () => { q('#pres-notes').style.fontSize = fs + 'px'; };
  applyFs();
  q('#pres-font-minus').onclick = () => { fs = Math.max(10, fs - 2); localStorage.setItem(NOTE_FONT_KEY, fs); applyFs(); };
  q('#pres-font-plus').onclick = () => { fs = Math.min(28, fs + 2); localStorage.setItem(NOTE_FONT_KEY, fs); applyFs(); };
  // указка
  q('#pres-pointer').onclick = () => q('#pres-pad').classList.toggle('hidden');
  const touch = q('#pres-touch');
  let pos = { x: 0.5, y: 0.5 }, last = null, holding = false;
  const sens = () => (+q('#pres-sens').value) / 100;
  touch.style.touchAction = 'none';
  touch.onpointerdown = e => {
    holding = true; last = { x: e.clientX, y: e.clientY };
    touch.setPointerCapture(e.pointerId);
    sendPointer(pos.x, pos.y, true, q('#pres-mode').value);
  };
  touch.onpointermove = e => {
    if (!holding || !last) return;
    const r = touch.getBoundingClientRect();
    pos.x = Math.min(1, Math.max(0, pos.x + (e.clientX - last.x) / r.width * sens()));
    pos.y = Math.min(1, Math.max(0, pos.y + (e.clientY - last.y) / r.height * sens()));
    last = { x: e.clientX, y: e.clientY };
    sendPointer(pos.x, pos.y, true, q('#pres-mode').value);
  };
  const up = () => {
    if (!holding) return;
    holding = false; last = null;
    sendPointer(pos.x, pos.y, false, q('#pres-mode').value);
  };
  touch.onpointerup = up; touch.onpointercancel = up;
  // гироскоп: бета/гамма -> смещение указки
  let gyro = false, g0 = null;
  q('#pres-gyro').onclick = async () => {
    if (!gyro && typeof DeviceOrientationEvent !== 'undefined' &&
        typeof DeviceOrientationEvent.requestPermission === 'function') {
      try { if ((await DeviceOrientationEvent.requestPermission()) !== 'granted') return; }
      catch { return; }
    }
    gyro = !gyro;
    g0 = null;
    q('#pres-gyro').classList.toggle('on', gyro);
  };
  window.addEventListener('deviceorientation', e => {
    if (!gyro || !holding) return;
    if (!g0) { g0 = { b: e.beta, g: e.gamma }; return; }
    pos.x = Math.min(1, Math.max(0, pos.x + (e.gamma - g0.g) / 90 * sens()));
    pos.y = Math.min(1, Math.max(0, pos.y + (e.beta - g0.b) / 90 * sens()));
    g0 = { b: e.beta, g: e.gamma };
    sendPointer(pos.x, pos.y, true, q('#pres-mode').value);
  });
  // клавиатура (пульт на ПК)
  window.addEventListener('keydown', presKeyHandler);
}

function presKeyHandler(e) {
  const p = el('pres-panel');
  if (!remote || !remote.open || !p || p.classList.contains('hidden')) return;
  const k = { ArrowRight: 'next', ArrowDown: 'next', ' ': 'next', PageDown: 'next',
              ArrowLeft: 'prev', ArrowUp: 'prev', PageUp: 'prev',
              KeyB: 'black', KeyW: 'white', Escape: 'end', F5: 'start' }[e.code || e.key];
  if (k) { sendKey(k); e.preventDefault(); }
}

function closePanel() {
  const p = el('pres-panel');
  if (p) p.remove();
  releaseScreen();
  volkeys(false);
  window.removeEventListener('keydown', presKeyHandler);
}

async function lockScreen() {
  try { if (navigator.wakeLock) wakeLock = await navigator.wakeLock.request('screen'); } catch {}
}
async function releaseScreen() {
  try { if (wakeLock) await wakeLock.release(); } catch {}
  wakeLock = null;
}

let lastSlideKey = '';
function renderPanel() {
  const p = el('pres-panel');
  if (!p || !remote) return;
  const q = s => p.querySelector(s);
  const st = remote.st;
  const slide = st && st.slide ? st.slide : '—';
  const total = st && st.total ? st.total : '—';
  q('#pres-nums').textContent = slide + ' / ' + total;
  q('#pres-title').textContent = (st && st.title) || 'Пульт презентации';
  const notes = (st && st.notes) || '';
  q('#pres-notes').textContent = notes;
  const cur = q('#pres-cur'), nth = q('#pres-no-thumb'), nxt = q('#pres-next-thumb');
  if (st && st.cur) { cur.src = 'data:image/png;base64,' + st.cur; cur.classList.remove('hidden'); nth.classList.add('hidden'); }
  else { cur.classList.add('hidden'); nth.classList.remove('hidden'); }
  if (st && st.next) { nxt.src = 'data:image/png;base64,' + st.next; nxt.classList.remove('hidden'); }
  else nxt.classList.add('hidden');
  // «Экран ПК» — есть только если хост умеет показ
  q('#pres-view').classList.toggle('hidden', !(remote.sess.caps && remote.sess.caps.screen));
  // новая смена слайда — лёгкая вибрация
  const key = slide + '/' + total;
  if (lastSlideKey && lastSlideKey !== key && navigator.vibrate) navigator.vibrate(15);
  lastSlideKey = key;
}

// таймер + часы
setInterval(() => {
  const p = el('pres-panel');
  if (!p || !remote) return;
  const q = s => p.querySelector(s);
  const end = remote.paused ? (remote._pausedAt || Date.now()) : Date.now();
  const t = Math.max(0, Math.floor((end - remote.t0) / 1000));
  q('#pres-timer').textContent =
    String(Math.floor(t / 60)).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0');
  q('#pres-clock').textContent = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}, 500);
