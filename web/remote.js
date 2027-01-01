// Удалённое управление и показ экрана.
// Принимающая сторона (host): согласие (3 модала + нативный MessageBox), захват экрана, ввод -> native.
// Запрашивающая сторона (ctl): сетка экранов, просмотр, ввод мышь/клавиатура/тач.
// Работает в режиме комнаты и в режиме друзей — по типу сообщения, а не роли.
import { bus, state, log, el, esc } from './common.js';
import { nativeAvailable, callNative, onNative } from './native.js';

const VK = {};
(function () {
  for (let i = 0; i < 26; i++) VK['Key' + String.fromCharCode(65 + i)] = 0x41 + i;
  for (let i = 0; i < 10; i++) { VK['Digit' + i] = 0x30 + i; VK['Numpad' + i] = 0x60 + i; }
  for (let i = 1; i <= 24; i++) VK['F' + i] = 0x6F + i;
  Object.assign(VK, {
    Backspace: 0x08, Tab: 0x09, Enter: 0x0D, NumpadEnter: 0x0D,
    ShiftLeft: 0xA0, ShiftRight: 0xA1, ControlLeft: 0xA2, ControlRight: 0xA3,
    AltLeft: 0xA4, AltRight: 0xA5, Pause: 0x13, CapsLock: 0x14, Escape: 0x1B,
    Space: 0x20, PageUp: 0x21, PageDown: 0x22, End: 0x23, Home: 0x24,
    ArrowLeft: 0x25, ArrowUp: 0x26, ArrowRight: 0x27, ArrowDown: 0x28,
    PrintScreen: 0x2C, Insert: 0x2D, Delete: 0x2E,
    MetaLeft: 0x5B, MetaRight: 0x5C, ContextMenu: 0x5D,
    NumpadMultiply: 0x6A, NumpadAdd: 0x6B, NumpadSubtract: 0x6D,
    NumpadDecimal: 0x6E, NumpadDivide: 0x6F, NumLock: 0x90, ScrollLock: 0x91,
    Semicolon: 0xBA, Equal: 0xBB, Comma: 0xBC, Minus: 0xBD, Period: 0xBE,
    Slash: 0xBF, Backquote: 0xC0, BracketLeft: 0xDB, Backslash: 0xDC,
    BracketRight: 0xDD, Quote: 0xDE
  });
})();

let myStream = null, videoSender = null, armed = false, controllingNick = null;
const viewers = new Map();
let focusedSess = null;
let heldKeys = new Set(), heldBtns = new Set();
let touch = { mode: 'direct', pts: new Map(), lastPinchY: 0, longT: null };

export function initRemote() {
  bus.on('ctrl', onCtrl);
  bus.on('remote-track', onRemoteTrack);
  bus.on('remote-input', onRemoteInput);
  bus.on('session-closed', sess => {
    if (focusedSess === sess) closeViewer(sess);
    viewers.delete(sess.id);
    renderGrid();
    if (controllingNick === sess.nick) stopControlled('Соединение разорвано.');
  });
  bus.on('session-recovering', sess => {
    if (focusedSess === sess) { const p = el('viewer-recov'); if (p) p.classList.remove('hidden'); }
    // безопасность: если восстановление затянулось >5 с — снимаем управление
    if (armed && controllingNick === sess.nick) setTimeout(() => {
      if (armed && sess.recovering && !sess.closed)
        stopControlled('Переподключение — управление отключено для безопасности. Запросите заново.');
    }, 5000);
  });
  bus.on('session-recovered', sess => {
    if (focusedSess === sess) { const p = el('viewer-recov'); if (p) p.classList.add('hidden'); }
  });
  onNative('disarmed', d => {
    armed = false;
    stopControlled(d && d.reason === 'hotkey' ? 'Экстренная остановка (Ctrl+Alt+End).' : 'Управление отключено.');
  });
  el('btn-stop-control').onclick = () => { if (focusedSess) adminStop(focusedSess); };
  el('btn-fullscreen').onclick = goFullscreen;
  el('btn-close-viewer').onclick = () => { if (focusedSess) closeViewer(focusedSess); };
  el('btn-touch-mode').onclick = e => {
    touch.mode = touch.mode === 'direct' ? 'trackpad' : 'direct';
    e.target.textContent = 'Режим: ' + (touch.mode === 'direct' ? 'касание' : 'тачпад');
  };
  el('btn-kbd').onclick = () => {
    el('special-keys').classList.toggle('hidden');
    el('kbd-proxy').classList.toggle('hidden');
    el('kbd-proxy').focus();
  };
  el('kbd-proxy').onkeydown = e => { if (focusedSess) { keySend(focusedSess, e.code, true); e.preventDefault(); } };
  el('kbd-proxy').onkeyup = e => { if (focusedSess) { keySend(focusedSess, e.code, false); e.preventDefault(); } };
  el('kbd-proxy').onblur = () => { if (focusedSess) releaseAll(focusedSess); };
  document.querySelectorAll('#special-keys button').forEach(b => {
    b.onclick = () => {
      if (!focusedSess) return;
      keySend(focusedSess, b.dataset.k, true);
      keySend(focusedSess, b.dataset.k, false);
    };
  });
}

// ============ входящие сообщения ============
function onCtrl(sess, m) {
  switch (m.t) {
    // запросы к нам (host)
    case 'view-req': return onViewReq(sess);
    case 'rc-request': return onRcRequest(sess);
    case 'sq': setScreenQuality(m.hi); return;
    case 'rc-stop': stopControlled('Сеанс завершён удалённой стороной.'); return;
    // ответы нам (ctl)
    case 'rc-denied': log(sess.nick + ' отклонил запрос: ' + (m.reason || ''), 'warn'); return;
    case 'rc-accept': log(sess.nick + ' разрешил управление.'); return;
    case 'screen-on': log(sess.nick + ': показ экрана начат.'); return;
    case 'screen-off':
      viewers.delete(sess.id);
      renderGrid();
      if (focusedSess === sess) closeViewer(sess);
      return;
  }
}

function onViewReq(sess) {
  confirmModal(`${esc(sess.nick)} просит показать ваш экран (только просмотр). Разрешить?`, ok => {
    if (ok) startScreenShare(sess);
    else sess.ctrl({ t: 'rc-denied', reason: 'Отклонено пользователем.' });
  });
}

async function onRcRequest(sess) {
  if (!nativeAvailable() || !state.caps.control) {
    sess.ctrl({ t: 'rc-denied', reason: 'Управление недоступно (нет программы/помощника).' });
    return;
  }
  const ok = await consentFlow(sess.nick);
  if (!ok) { sess.ctrl({ t: 'rc-denied', reason: 'Отклонено пользователем.' }); return; }
  const r = await callNative('input.arm');
  if (!r.ok) { sess.ctrl({ t: 'rc-denied', reason: 'Отклонено системой.' }); return; }
  armed = true;
  controllingNick = sess.nick;
  sess.ctrl({ t: 'rc-accept' });
  if (!myStream) startScreenShare(sess);
  showHostBanner(sess.nick);
  log('Удалённое управление АКТИВНО: ' + sess.nick, 'warn');
}

async function startScreenShare(sess) {
  try {
    myStream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 60 } }, audio: true });
    const track = myStream.getVideoTracks()[0];
    track.contentHint = 'motion';
    track.onended = () => { stopScreenShare(); sess.ctrl({ t: 'screen-off' }); };
    videoSender = sess.pc.addTrack(track, myStream);
    // предпочитаем H.264 (аппаратный), затем VP9
    try {
      const caps = RTCRtpSender.getCapabilities('video');
      if (caps && caps.codecs) {
        const h264 = caps.codecs.filter(c => /h264/i.test(c.mimeType));
        const vp9 = caps.codecs.filter(c => /vp9/i.test(c.mimeType));
        const rest = caps.codecs.filter(c => !/h264|vp9/i.test(c.mimeType));
        const pref = [...h264, ...vp9, ...rest];
        if (pref.length) {
          const trans = sess.pc.getTransceivers().find(t => t.sender === videoSender);
          if (trans && trans.setCodecPreferences) trans.setCodecPreferences(pref);
        }
      }
    } catch {}
    myStream.getAudioTracks().forEach(t => sess.pc.addTrack(t, myStream));
    state.allow.screen = true;
    sess.ctrl({ t: 'screen-on' });
    log('Показ экрана активен.');
  } catch (e) {
    log('Захват экрана отклонён: ' + e.message, 'warn');
    sess.ctrl({ t: 'rc-denied', reason: 'Захват экрана отклонён.' });
  }
}

async function setScreenQuality(hi) {
  if (!videoSender) return;
  try {
    const p = videoSender.getParameters();
    p.encodings = [hi
      ? { maxBitrate: 50_000_000, scaleResolutionDownBy: 1, maxFramerate: 60 }
      : { maxBitrate: 400_000, scaleResolutionDownBy: 3 }];
    p.degradationPreference = 'maintain-framerate';
    await videoSender.setParameters(p);
  } catch {}
}

function stopScreenShare() {
  if (myStream) { myStream.getTracks().forEach(t => t.stop()); myStream = null; }
  if (videoSender) { try { videoSender.track && videoSender.replaceTrack(null); } catch {} videoSender = null; }
  state.allow.screen = false;
}

function stopControlled(msg) {
  armed = false;
  if (controllingNick) {
    const sess = [...state.sessions.values()].find(s => s.nick === controllingNick);
    if (sess) sess.ctrl({ t: 'rc-stop' });
  }
  controllingNick = null;
  if (nativeAvailable()) callNative('input.disarm').catch(() => {});
  el('host-banner').classList.add('hidden');
  if (msg) log(msg, 'warn');
}

function showHostBanner(nick) {
  el('host-banner-nick').textContent = nick;
  el('host-banner').classList.remove('hidden');
  el('btn-host-stop').onclick = () => stopControlled('Вы остановили сеанс.');
}

// ---------- три модала согласия ----------
export function consentFlow(nick) {
  return new Promise(resolve => {
    step1(nick, ok => { if (!ok) return resolve(false);
      step2(nick, ok2 => { if (!ok2) return resolve(false); step3(nick, resolve); }); });
  });
}
function modalShell(html) {
  const back = document.createElement('div');
  back.className = 'modal-back';
  back.innerHTML = `<div class="modal">${html}</div>`;
  el('modal-root').appendChild(back);
  return back;
}
function countdown(btn, secs) {
  let n = secs;
  btn.disabled = true;
  btn.dataset.label = btn.textContent;
  btn.textContent += ' (' + n + ')';
  const t = setInterval(() => {
    n--;
    btn.textContent = n > 0 ? btn.dataset.label + ' (' + n + ')' : btn.dataset.label;
    if (n <= 0) clearInterval(t);
  }, 1000);
  return t;
}
function countdownDone(btn) { return !/\(\d+\)/.test(btn.textContent); }

function step1(nick, cb) {
  const back = modalShell(`
    <h2>ВНИМАНИЕ! Шаг 1 из 3</h2>
    <p>Это опасно. Удалённый человек (<b>${esc(nick)}</b>) сможет управлять вашей мышью и клавиатурой,
    открывать файлы, запускать программы, видеть всё на экране.</p>
    <p><b>Никогда не разрешайте это незнакомым людям или тем, кто вас торопит или просит по телефону.
    Мошенники часто используют такие программы.</b></p>
    <div class="row"><button class="no">Отклонить</button><button class="yes danger">Я понимаю риск</button></div>`);
  const yes = back.querySelector('.yes'), no = back.querySelector('.no');
  countdown(yes, 5);
  const g = setInterval(() => { if (countdownDone(yes) || !yes.isConnected) { yes.disabled = false; clearInterval(g); } }, 300);
  no.onclick = () => { back.remove(); cb(false); };
  yes.onclick = () => { back.remove(); cb(true); };
}
function step2(nick, cb) {
  const back = modalShell(`
    <h2>Шаг 2 из 3 — подтверждение доверия</h2>
    <p>Вы точно доверяете <b>${esc(nick)}</b>? Вы разрешаете <b>ПОЛНЫЙ</b> контроль над этим компьютером.</p>
    <label><input type="checkbox" class="trust"> Я доверяю этому человеку и осознаю последствия</label>
    <div class="row"><button class="no">Отклонить</button><button class="yes danger" disabled>Разрешить управление</button></div>`);
  const yes = back.querySelector('.yes'), no = back.querySelector('.no'), chk = back.querySelector('.trust');
  const t = countdown(yes, 5);
  const gate = () => { yes.disabled = !(chk.checked && countdownDone(yes)); };
  chk.onchange = gate;
  const g = setInterval(() => { gate(); if (!yes.isConnected) clearInterval(g); }, 400);
  no.onclick = () => { clearInterval(t); clearInterval(g); back.remove(); cb(false); };
  yes.onclick = () => { if (chk.checked) { back.remove(); cb(true); } };
}
function step3(nick, cb) {
  const back = modalShell(`
    <h2>Шаг 3 из 3 — финальное подтверждение</h2>
    <p>Введите слово <b>РАЗРЕШАЮ</b>, чтобы дать <b>${esc(nick)}</b> полный контроль.</p>
    <p class="hint">Экстренная остановка в любой момент: <b>Ctrl+Alt+End</b>.</p>
    <input type="text" class="word" placeholder="РАЗРЕШАЮ" autocomplete="off">
    <div class="row"><button class="no">Отклонить</button><button class="yes danger" disabled>Начать сеанс</button></div>`);
  const yes = back.querySelector('.yes'), no = back.querySelector('.no'), inp = back.querySelector('.word');
  inp.oninput = () => { yes.disabled = inp.value.trim() !== 'РАЗРЕШАЮ'; };
  no.onclick = () => { back.remove(); cb(false); };
  yes.onclick = () => { back.remove(); cb(true); };
}
export function inputModal(title, def) {
  return new Promise(resolve => {
    const back = modalShell(`
      <h3>${esc(title)}</h3>
      <input type="text" class="word" value="${esc(def || '')}" autocomplete="off">
      <div class="row"><button class="no">Отмена</button><button class="ok">ОК</button></div>`);
    const inp = back.querySelector('.word');
    const done = v => { back.remove(); resolve(v); };
    back.querySelector('.no').onclick = () => done(null);
    back.querySelector('.ok').onclick = () => done(inp.value.trim() || null);
    inp.onkeydown = e => { if (e.key === 'Enter') done(inp.value.trim() || null); if (e.key === 'Escape') done(null); };
    inp.focus(); inp.select();
  });
}

export function confirmModal(html, cb) {
  const back = modalShell(`<p>${html}</p>
    <div class="row"><button class="no">Отклонить</button><button class="yes">Да</button></div>`);
  back.querySelector('.no').onclick = () => { back.remove(); cb(false); };
  back.querySelector('.yes').onclick = () => { back.remove(); cb(true); };
}

// ввод -> native
function onRemoteInput(sess, m) {
  if (!armed || !nativeAvailable()) return;
  callNative('input.send', m).catch(() => {});
}

// ============ сторона запрашивающего ============
export function requestView(sess) { sess.ctrl({ t: 'view-req' }); }
export function requestControl(sess) { sess.ctrl({ t: 'rc-request' }); }
export function adminStop(sess) {
  sess.ctrl({ t: 'rc-stop' });
  closeViewer(sess);
}

function onRemoteTrack(sess, e) {
  // минимальная задержка на приёмнике
  try { if (e.receiver) { e.receiver.playoutDelayHint = 0; e.receiver.jitterBufferTarget = 0; } } catch {}
  let v = viewers.get(sess.id);
  if (!v) {
    const wrap = document.createElement('div');
    wrap.className = 'screen-cell';
    wrap.innerHTML = `<video autoplay playsinline muted></video><div class="lbl">${esc(sess.nick)}</div>`;
    const video = wrap.querySelector('video');
    wrap.onclick = () => focusViewer(sess);
    el('screens-grid').appendChild(wrap);
    v = { video, wrap };
    viewers.set(sess.id, v);
    renderGrid();
  }
  v.video.srcObject = e.streams[0];
}

function renderGrid() {
  const g = el('screens-grid');
  g.classList.toggle('empty', g.children.length === 0);
  if (!g.children.length) g.innerHTML = '<p class="hint">Экраны появятся здесь, когда собеседники включат показ.</p>';
}

function focusViewer(sess) {
  focusedSess = sess;
  const v = viewers.get(sess.id);
  if (!v) return;
  el('viewer-wrap').classList.remove('hidden');
  el('viewer-nick').textContent = sess.nick;
  const big = el('remote-video');
  big.srcObject = v.video.srcObject;
  attachInput(big, sess);
  attachKeyboard(sess);
  sess.ctrl({ t: 'sq', hi: true });
  el('btn-stop-control').classList.toggle('hidden', !sess.caps.control);
}

export function closeViewer(sess) {
  if (sess) sess.ctrl({ t: 'sq', hi: false });
  el('remote-video').srcObject = null;
  el('viewer-wrap').classList.add('hidden');
  focusedSess = null;
  if (sess) releaseAll(sess);
}

function attachInput(video, sess) {
  video.onmousemove = e => {
    const p = normCoords(e, video);
    if (p) sess.inputSend({ kind: 'move', x: p.x, y: p.y }, false);
  };
  video.onmousedown = e => {
    const p = normCoords(e, video);
    if (p) sess.inputSend({ kind: 'move', x: p.x, y: p.y }, false);
    sess.inputSend({ kind: 'mbtn', btn: e.button, down: '1' }, true);
    heldBtns.add(e.button); e.preventDefault(); video.focus();
  };
  video.onmouseup = e => {
    sess.inputSend({ kind: 'mbtn', btn: e.button, down: '0' }, true);
    heldBtns.delete(e.button); e.preventDefault();
  };
  video.onwheel = e => {
    sess.inputSend({ kind: 'wheel', dx: -e.deltaX, dy: -e.deltaY }, true);
    e.preventDefault();
  };
  video.oncontextmenu = e => e.preventDefault();
  video.tabIndex = 0;
  attachTouch(video, sess);
}

function attachTouch(video, sess) {
  video.style.touchAction = 'none';
  video.ontouchstart = e => {
    e.preventDefault();
    for (const t of e.changedTouches) touch.pts.set(t.identifier, { x: t.clientX, y: t.clientY });
    if (e.touches.length === 1) {
      const t0 = e.touches[0];
      touch.longT = setTimeout(() => {
        const p = normPoint(t0, video);
        if (p) {
          sess.inputSend({ kind: 'move', x: p.x, y: p.y }, false);
          sess.inputSend({ kind: 'mbtn', btn: 2, down: '1' }, true);
          sess.inputSend({ kind: 'mbtn', btn: 2, down: '0' }, true);
        }
        touch.longT = 'fired';
      }, 550);
    } else if (e.touches.length === 2) {
      clearTimeout(touch.longT); touch.longT = null;
      touch.lastPinchY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
    }
  };
  video.ontouchmove = e => {
    e.preventDefault();
    if (e.touches.length === 1 && touch.longT !== 'fired') {
      clearTimeout(touch.longT); touch.longT = null;
      const t0 = e.touches[0];
      const p = normPoint(t0, video);
      if (!p) return;
      sess.inputSend({ kind: 'move', x: p.x, y: p.y }, false);
      touch.pts.set(t0.identifier, { x: t.clientX, y: t.clientY });
    } else if (e.touches.length === 2) {
      const y = (e.touches[0].clientY + e.touches[1].clientY) / 2;
      const dy = (touch.lastPinchY - y) * 3;
      if (Math.abs(dy) > 2) sess.inputSend({ kind: 'wheel', dx: 0, dy: Math.round(dy) }, true);
      touch.lastPinchY = y;
    }
  };
  video.ontouchend = e => {
    e.preventDefault();
    for (const t of e.changedTouches) touch.pts.delete(t.identifier);
    if (e.touches.length === 0) {
      if (touch.longT && touch.longT !== 'fired') {
        clearTimeout(touch.longT);
        const p = normPoint(e.changedTouches[0], video);
        if (p) {
          sess.inputSend({ kind: 'move', x: p.x, y: p.y }, false);
          sess.inputSend({ kind: 'mbtn', btn: 0, down: '1' }, true);
          sess.inputSend({ kind: 'mbtn', btn: 0, down: '0' }, true);
        }
      }
      touch.longT = null;
    }
  };
}

export function keySend(sess, code, down) {
  const vk = VK[code];
  if (vk == null) return;
  sess.inputSend({ kind: 'key', vk, down: down ? '1' : '0' }, true);
  if (down) heldKeys.add(vk); else heldKeys.delete(vk);
}

export function attachKeyboard(sess) {
  window.onkeydown = e => {
    if (!viewerFocused()) return;
    keySend(sess, e.code, true);
    e.preventDefault();
  };
  window.onkeyup = e => {
    if (!viewerFocused()) return;
    keySend(sess, e.code, false);
    e.preventDefault();
  };
  window.onblur = () => releaseAll(sess);
}

function viewerFocused() {
  return focusedSess && (document.activeElement === el('remote-video') ||
    document.fullscreenElement === el('viewer-wrap'));
}

function releaseAll(sess) {
  for (const vk of heldKeys) sess.inputSend({ kind: 'key', vk, down: '0' }, true);
  for (const b of heldBtns) sess.inputSend({ kind: 'mbtn', btn: b, down: '0' }, true);
  heldKeys.clear(); heldBtns.clear();
}

function normPoint(t, video) {
  return normCoords({ clientX: t.clientX, clientY: t.clientY }, video);
}
function normCoords(e, video) {
  const r = video.getBoundingClientRect();
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) return null;
  const scale = Math.min(r.width / vw, r.height / vh);
  const dw = vw * scale, dh = vh * scale;
  const x = (e.clientX - r.left - (r.width - dw) / 2) / dw;
  const y = (e.clientY - r.top - (r.height - dh) / 2) / dh;
  if (x < 0 || x > 1 || y < 0 || y > 1) return null;
  return { x, y };
}

export async function goFullscreen() {
  try {
    await el('viewer-wrap').requestFullscreen();
    try { await navigator.keyboard.lock(); } catch {}
  } catch (e) { log('Полный экран: ' + e.message, 'warn'); }
}

export function setTouchMode(mode) { touch.mode = mode; }
export function userControlled() { return armed; }
export function stopScreenAndControl() { stopControlled('Остановлено.'); stopScreenShare(); }
