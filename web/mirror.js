// Зеркало телефона на ПК (scrcpy-like, без кабеля).
// Телефон (Android-приложение): MediaProjection -> H.264 Annex-B -> канал 'mirror'.
// ПК: WebCodecs VideoDecoder -> canvas; мышь/клавиатура -> {t:'mc'} -> android.ctl.
//
// Бинарный протокол канала 'mirror': [u8 тип][u8 flags][f64 ts,мс][payload]
//   тип 0 = cfg (JSON {codec,w,h}), 1 = кадр (flags bit0 = key), 2 = конец.
// Ctrl-канал: mirror-req/offer/ok/deny/end/kf/q.
// Управление — по надёжному inputr как {t:'mc', e:{k:'tap'|'long'|'ptr'|'scroll'|'text'|'key',...}}.
import { bus, state, log, el, esc, toast } from './common.js';
import { nativeAvailable, callNative, onNative } from './native.js';
import { confirmModal, consentFlow } from './remote.js';

const MT_CFG = 0, MT_FRAME = 1, MT_END = 2;
const CONGESTION = 1024 * 1024;   // >1 МБ в буфере — сбрасываем не-ключевые кадры
const DEF_BITRATE = 4_000_000;

let hostSess = null;      // телефон: чей ПК смотрит экран
let hostPending = false;  // идёт согласие
let viewer = null;        // ПК: {sess, dec, canvas, ...}
let fakePhone = null;     // e2e: {consent:bool, ctl:bool, onKeyframe,onQuality}
let feedFn = null;        // e2e: источник кадров зовёт mirrorFeed

export function initMirror() {
  bus.on('ctrl', onCtrl);
  bus.on('remote-input', onRemoteInput);
  bus.on('mirror-data', onMirrorData);
  bus.on('session-closed', s => {
    if (hostSess === s) stopHosting('соединение закрыто');
    if (viewer && viewer.sess === s) closeViewer('соединение закрыто');
  });
  bus.on('session-recovering', s => {
    // безопасность: долгое переподключение — снимаем управление, видео может продолжаться
    if (hostSess === s && s.mirror && s.mirror.armed) {
      s.mirror.recoverT = setTimeout(() => {
        if (hostSess === s && s.recovering) disarmCtl(s);
      }, 5000);
    }
  });
  bus.on('session-recovered', s => {
    if (s.mirror && s.mirror.recoverT) { clearTimeout(s.mirror.recoverT); s.mirror.recoverT = 0; }
  });
  // кадры из нативного плагина (Android) -> на канал
  onNative('mirror', m => mirrorFeed(m));
}

// ===================== КАНАЛ =====================
function mstate(sess) { return sess.mirror || (sess.mirror = {}); }

function ensureDc(sess) {
  const m = mstate(sess);
  if (!m.dc) {
    m.dc = sess.pc.createDataChannel('mirror', { ordered: true });
    m.dc.binaryType = 'arraybuffer';
    m.dc.onclose = () => { if (hostSess === sess) stopHosting('канал закрыт'); };
  }
  return m.dc;
}

function bufAmt(m) { return m._fakeBuf != null ? m._fakeBuf : (m.dc ? m.dc.bufferedAmount : 0); }

function sendPacket(sess, type, flags, ts, payload) {
  const m = mstate(sess);
  const dc = m.dc;
  if (!dc || dc.readyState !== 'open') return false;
  const n = 10 + (payload ? payload.byteLength : 0);
  const b = new ArrayBuffer(n), dv = new DataView(b);
  dv.setUint8(0, type); dv.setUint8(1, flags | 0); dv.setFloat64(2, ts || 0);
  if (payload) new Uint8Array(b, 10).set(payload);
  dc.send(b);
  m.txBytes = (m.txBytes || 0) + n;
  return true;
}

function sendCfg(sess, cfg) {
  sendPacket(sess, MT_CFG, 0, performance.now(), new TextEncoder().encode(JSON.stringify(cfg)));
}

// отправка кадра с политикой перегрузки канала
function sendFrame(sess, key, ts, data) {
  const m = mstate(sess);
  if (!m.dc || m.dc.readyState !== 'open') return;
  if (m.dropUntilKey && !key) { m.drops = (m.drops || 0) + 1; return; }
  if (bufAmt(m) > CONGESTION && !key) {
    // перегруз: сбрасываем до следующего ключевого, просим keyframe и снижаем битрейт
    m.dropUntilKey = true;
    m.drops = (m.drops || 0) + 1;
    adaptBitrate(sess, 0.7);
    requestKeyframe(sess);
    return;
  }
  if (m.dropUntilKey && key) {
    m.dropUntilKey = false;
    m.lastAdapt = Date.now();
  }
  sendPacket(sess, MT_FRAME, key ? 1 : 0, ts, data);
}

function adaptBitrate(sess, k) {
  const m = mstate(sess);
  m.bitrate = Math.max(200_000, Math.round((m.bitrate || DEF_BITRATE) * k));
  if (fakePhone && fakePhone.onQuality) fakePhone.onQuality(m.bitrate);
  else callNative('android.mirror.quality', { bitrate: m.bitrate }).catch(() => {});
}

// после 5 с чистой работы аккуратно поднимаем битрейт обратно (x1.1, до выбранного)
setInterval(() => {
  if (!hostSess) return;
  const m = mstate(hostSess);
  if (m.maxBitrate && m.bitrate < m.maxBitrate && Date.now() - (m.lastAdapt || 0) > 5000) {
    m.bitrate = Math.min(m.maxBitrate, Math.round(m.bitrate * 1.1));
    if (fakePhone && fakePhone.onQuality) fakePhone.onQuality(m.bitrate);
    else callNative('android.mirror.quality', { bitrate: m.bitrate }).catch(() => {});
    m.lastAdapt = Date.now();
  }
}, 5000);

function requestKeyframe(sess) {
  if (fakePhone && fakePhone.onKeyframe) { fakePhone.onKeyframe(); return; }
  callNative('android.mirror.key').catch(() => {});
}

// единая точка входа кадров: нативный Channel ('mirror' native-ev) или тестовый feed
// m = {k:'cfg',w,h,codec} | {k:'f',key,ts,d:base64} | {k:'end'}
export function mirrorFeed(m) {
  const sess = hostSess;
  if (!sess) return;
  if (m.k === 'cfg') sendCfg(sess, { codec: m.codec, w: m.w, h: m.h });
  else if (m.k === 'f') sendFrame(sess, !!m.key, m.ts || performance.now(), b64(m.d));
  else if (m.k === 'end') sendPacket(sess, MT_END, 0, performance.now(), null);
}

function b64(s) {
  const bin = atob(s), u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

// ===================== ТЕЛЕФОН (хост) =====================
function onCtrl(sess, m) {
  switch (m.t) {
    case 'mirror-req': return onMirrorReq(sess);
    case 'mirror-offer': return onMirrorOffer(sess);
    case 'mirror-ok': return onMirrorOk(sess, m);
    case 'mirror-deny': return onMirrorDeny(sess, m);
    case 'mirror-end':
      if (viewer && viewer.sess === sess) return closeViewer(m.reason);
      if (hostSess === sess) return stopHosting(m.reason);
      return;
    case 'mirror-kf': if (hostSess === sess) requestKeyframe(sess); return;
    case 'mirror-q':
      if (hostSess === sess) {
        const a = mstate(sess);
        if (m.bitrate) { a.maxBitrate = m.bitrate; a.bitrate = m.bitrate; }
        if (fakePhone && fakePhone.onQuality) fakePhone.onQuality(a.bitrate, m.maxSize, m.fps);
        else callNative('android.mirror.quality',
          { bitrate: a.bitrate, maxSize: m.maxSize, fps: m.fps }).catch(() => {});
      }
      return;
  }
}

async function onMirrorReq(sess) {
  if (hostSess || hostPending) { sess.ctrl({ t: 'mirror-deny', reason: 'занято' }); return; }
  if (fakePhone ? !fakePhone.consent
                : !(nativeAvailable() && state.platform === 'android')) {
    sess.ctrl({ t: 'mirror-deny', reason: 'нужно приложение aConnector на Android' });
    return;
  }
  hostPending = true;
  try {
    const ok = fakePhone ? true : await consentFlow(sess.nick); // полный контроль — 3 шага
    if (!ok) { sess.ctrl({ t: 'mirror-deny', reason: 'отклонено' }); return; }
    let ctl = { enabled: false };
    try { ctl = await callNative('android.ctl.status'); } catch {}
    if (fakePhone && fakePhone.ctl) ctl = { enabled: true };
    // MediaProjection: системный диалог на телефоне (в e2e — заглушка)
    if (!fakePhone) {
      const r = await callNative('android.mirror.start',
        { maxSize: 1280, bitrate: DEF_BITRATE, fps: 30 });
      if (!r || !r.ok) { sess.ctrl({ t: 'mirror-deny', reason: 'захват отклонён' }); return; }
      try { await callNative('android.ctl.arm', { on: true }); } catch {}
    }
    hostSess = sess;
    const a = mstate(sess);
    a.armed = !!ctl.enabled;
    a.bitrate = DEF_BITRATE; a.maxBitrate = DEF_BITRATE;
    a.ctlLog = [];
    ensureDc(sess);
    sess.ctrl({ t: 'mirror-ok', control: a.armed });
    showMirrorBanner(sess.nick);
    log('Экран телефона показывается ' + sess.nick + (a.armed ? ' (с управлением)' : ''), 'warn');
  } finally { hostPending = false; }
}

// телефон сам просит показать его экран -> на ПК подтверждение открытия вьюера
function onMirrorOffer(sess) {
  confirmModal(`<b>${esc(sess.nick)}</b> предлагает показать экран телефона. Открыть просмотр?`, ok => {
    if (ok) requestMirror(sess);
  });
}

function disarmCtl(sess) {
  const a = mstate(sess);
  a.armed = false;
  callNative('android.ctl.disarm').catch(() => {});
  sess.ctrl({ t: 'mirror-ctl-off' });
  log('Управление телефоном отключено (переподключение).', 'warn');
}

export function stopHosting(reason) {
  const s = hostSess;
  hostSess = null;
  if (s) {
    const a = mstate(s);
    a.armed = false;
    if (a.recoverT) { clearTimeout(a.recoverT); a.recoverT = 0; }
    sendPacket(s, MT_END, 0, performance.now(), null);
    if (s.connected) s.ctrl({ t: 'mirror-end', reason });
    callNative('android.mirror.stop').catch(() => {});
    callNative('android.ctl.disarm').catch(() => {});
  }
  hideMirrorBanner();
  if (reason) log('Показ экрана телефона остановлен: ' + reason);
}

export function showMirrorBanner(nick) {
  let b = el('mirror-banner');
  if (!b) {
    b = document.createElement('div');
    b.id = 'mirror-banner';
    b.innerHTML = 'ВАШИМ ТЕЛЕФОНОМ УПРАВЛЯЕТ <b id="mirror-banner-nick"></b> — ' +
      '<button id="btn-mirror-stop" class="danger">СТОП</button>';
    document.body.appendChild(b);
    b.querySelector('#btn-mirror-stop').onclick = () => stopHosting('остановлено на телефоне');
  }
  b.querySelector('#mirror-banner-nick').textContent = nick || '';
  b.classList.remove('hidden');
}
function hideMirrorBanner() { const b = el('mirror-banner'); if (b) b.classList.add('hidden'); }

// ---------- входящее управление ----------
function onRemoteInput(sess, m) {
  if (m.t !== 'mc') return;
  if (sess !== hostSess) return;
  const a = mstate(sess);
  if (!a.armed) return;                     // без управления — игнор
  a.ctlLog.push(m.e);                       // журнал для e2e/диагностики
  if (fakePhone) return;
  callNative('android.ctl', m.e).catch(() => {});
}

// ===================== ПК (вьюер) =====================
let reqTimeout = null;

export function requestMirror(sess) {
  if (!sess || !sess.connected) { toast('Нет соединения', 'warn'); return; }
  if (viewer && viewer.sess === sess) { openMirrorView(); return; }
  viewer = { sess, dec: null, cfg: null, frames: 0, bytes: 0, fps: 0, _fc: 0 };
  sess.ctrl({ t: 'mirror-req' });
  clearTimeout(reqTimeout);
  reqTimeout = setTimeout(() => {
    if (viewer && viewer.sess === sess && !viewer.open) {
      viewer = null; toast('Зеркало: нет ответа', 'warn');
    }
  }, 10000);
}

function onMirrorOk(sess, m) {
  if (!viewer || viewer.sess !== sess) return;
  clearTimeout(reqTimeout);
  viewer.open = true;
  viewer.control = !!m.control;
  openMirrorView();
  sess.ctrl({ t: 'mirror-kf' }); // сразу просим ключевой кадр
  toast('Экран телефона: трансляция началась');
}

function onMirrorDeny(sess, m) {
  if (!viewer || viewer.sess !== sess) return;
  clearTimeout(reqTimeout);
  viewer = null;
  toast('Зеркало отклонено: ' + (m.reason || ''), 'warn');
}

function onMirrorData(sess, data) {
  if (!viewer || viewer.sess !== sess || !(data instanceof ArrayBuffer) || data.byteLength < 10) return;
  const dv = new DataView(data);
  const type = dv.getUint8(0), flags = dv.getUint8(1), ts = dv.getFloat64(2);
  const payload = new Uint8Array(data, 10);
  if (type === MT_CFG) {
    let cfg; try { cfg = JSON.parse(new TextDecoder().decode(payload)); } catch { return; }
    viewer.cfg = cfg;
    configureDecoder(sess, cfg);
    sess.ctrl({ t: 'mirror-kf' });
  } else if (type === MT_FRAME) {
    decodeFrame(sess, (flags & 1) !== 0, ts, payload);
  } else if (type === MT_END) {
    closeViewer('трансляция завершена');
  }
}

function configureDecoder(sess, cfg) {
  if (!viewer) return;
  if (!('VideoDecoder' in window)) {
    mirrorError('В этом браузере нет WebCodecs — просмотр экрана телефона недоступен.');
    return;
  }
  try {
    if (viewer.dec && viewer.dec.state !== 'closed') viewer.dec.close();
    viewer.dec = new VideoDecoder({
      output: f => { drawFrame(f); f.close(); },
      error: () => { decError(sess); },
    });
    viewer.dec.configure({ codec: cfg.codec, optimizeForLatency: true });
    const c = viewer.canvas;
    if (c) { c.width = cfg.w; c.height = cfg.h; fitCanvas(); }
    viewer.cfgOk = true;
  } catch (e) {
    mirrorError('Кодек ' + cfg.codec + ' не поддерживается: ' + e.message);
  }
}

function decError(sess) {
  if (!viewer) return;
  try { viewer.dec && viewer.dec.reset(); } catch {}
  if (viewer.cfg) configureDecoder(sess, viewer.cfg);
  sess.ctrl({ t: 'mirror-kf' });
}

function decodeFrame(sess, key, ts, data) {
  const v = viewer;
  if (!v || !v.dec || v.dec.state !== 'configured') return;
  viewer.frames++; viewer.bytes += data.byteLength; viewer._fc++;
  try {
    v.dec.decode(new EncodedVideoChunk({
      type: key ? 'key' : 'delta', timestamp: Math.round(ts * 1000), data,
    }));
  } catch { decError(sess); }
}

function drawFrame(frame) {
  const v = viewer; if (!v) return;
  const c = v.canvas; if (!c) return;
  const ctx = c.getContext('2d');
  ctx.drawImage(frame, 0, 0, c.width, c.height);
}

// ---------- UI вьюера ----------
function openMirrorView() {
  let o = el('mirror-viewer');
  if (!o) {
    o = document.createElement('div');
    o.id = 'mirror-viewer';
    o.innerHTML = `
      <div id="mv-bar">
        <b id="mv-title">Экран телефона</b>
        <span id="mv-stats" class="hint"></span>
        <select id="mv-q" title="Качество">
          <option value="1280,4000000,30">720p 4Мбит</option>
          <option value="720,1500000,30">низкое</option>
          <option value="1600,8000000,60">высокое</option>
        </select>
        <button id="mv-clip" title="Вставить буфер ПК как текст">Вставить буфер</button>
        <button id="mv-rot" title="Повернуть вид">⟳</button>
        <button id="mv-fs">Полный экран</button>
        <button id="mv-close">Закрыть</button>
      </div>
      <div id="mv-stage"><canvas id="mv-canvas"></canvas><div id="mv-err" class="hidden"></div></div>
      <div id="mv-keys">
        <button data-k="back">◀ Назад</button><button data-k="home">● Домой</button>
        <button data-k="recents">▣ Обзор</button><button data-k="notifications">Шторка</button>
        <button data-k="lock">Блокировка</button><button data-k="screenshot">Снимок</button>
      </div>
      <div id="mv-noctl" class="hidden">Управление недоступно: на телефоне не включена служба
        спец. возможностей aConnector. Только просмотр.</div>`;
    document.body.appendChild(o);
    wireViewer(o);
  }
  o.classList.remove('hidden');
  placeOv();
}

function placeOv() {
  const o = el('mirror-viewer'); if (!o) return;
  const v = viewer;
  o.querySelector('#mv-title').textContent = 'Экран телефона: ' + (v && v.sess ? v.sess.nick : '');
  o.querySelector('#mv-noctl').classList.toggle('hidden', !v || v.control !== false);
}

function wireViewer(o) {
  const q = s => o.querySelector(s);
  const canvas = q('#mv-canvas');
  q('#mv-close').onclick = () => closeViewer('закрыто');
  q('#mv-fs').onclick = () => { const st = q('#mv-stage'); (st.requestFullscreen || (() => {})).call(st); };
  q('#mv-rot').onclick = () => { o.classList.toggle('mv-rot'); fitCanvas(); };
  q('#mv-clip').onclick = async () => {
    try { const t = await navigator.clipboard.readText(); if (t) sendCtl({ k: 'text', s: t }); }
    catch { toast('Буфер недоступен', 'warn'); }
  };
  q('#mv-q').onchange = e => {
    const [maxSize, bitrate, fps] = e.target.value.split(',').map(Number);
    if (viewer && viewer.sess) viewer.sess.ctrl({ t: 'mirror-q', maxSize, bitrate, fps });
  };
  q('#mv-keys').addEventListener('click', e => {
    const k = e.target.dataset && e.target.dataset.k;
    if (k) sendCtl({ k: 'key', key: k });
  });
  // --- мышь/тач: tap, drag в реальном времени, правый=назад, средний=домой, колесо=скролл
  let drag = null, lastMv = 0;
  const norm = e => {
    const r = canvas.getBoundingClientRect();
    return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
  };
  canvas.style.touchAction = 'none';
  canvas.oncontextmenu = e => e.preventDefault();
  canvas.onpointerdown = e => {
    if (e.button === 1) { sendCtl({ k: 'key', key: 'home' }); e.preventDefault(); return; }
    if (e.button === 2) { sendCtl({ k: 'key', key: 'back' }); return; }
    if (e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    const p = norm(e);
    drag = p;
    sendCtl({ k: 'ptr', ph: 'down', x: p.x, y: p.y });
  };
  canvas.onpointermove = e => {
    if (!drag) return;
    const now = performance.now();
    if (now - lastMv < 33) return; // ~30 Гц
    lastMv = now;
    const p = norm(e);
    sendCtl({ k: 'ptr', ph: 'move', x: p.x, y: p.y });
  };
  const up = e => {
    if (!drag) return;
    const p = norm(e);
    sendCtl({ k: 'ptr', ph: 'up', x: p.x, y: p.y });
    drag = null;
  };
  canvas.onpointerup = up; canvas.onpointercancel = up;
  canvas.onwheel = e => {
    e.preventDefault();
    const r = canvas.getBoundingClientRect();
    sendCtl({ k: 'scroll', x: (e.clientX - r.left) / r.width,
      y: (e.clientY - r.top) / r.height, dy: e.deltaY / r.height });
  }, { passive: false };
  // клавиатура внутри вьюера
  o.tabIndex = -1;
  o.addEventListener('keydown', e => {
    if (e.target && /INPUT|SELECT|TEXTAREA/.test(e.target.tagName)) return;
    if (e.key === 'Escape') { sendCtl({ k: 'key', key: 'back' }); e.preventDefault(); }
    else if (e.key === 'Backspace') { sendCtl({ k: 'key', key: 'backspace' }); e.preventDefault(); }
    else if (e.key === 'Enter') { sendCtl({ k: 'key', key: 'enter' }); e.preventDefault(); }
    else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      sendCtl({ k: 'text', s: e.key }); e.preventDefault();
    }
  });
  window.addEventListener('resize', fitCanvas);
  viewer && (viewer.canvas = canvas);
}

function sendCtl(e) {
  if (viewer && viewer.sess && viewer.sess.connected)
    viewer.sess.inputSend({ t: 'mc', e }, true);
}

export function fitCanvas() {
  const o = el('mirror-viewer'); if (!o) return;
  const c = o.querySelector('#mv-canvas'), st = o.querySelector('#mv-stage');
  if (!c || !st) return;
  const rot = o.classList.contains('mv-rot');
  const cw = rot ? c.height : c.width, ch = rot ? c.width : c.height;
  if (!cw || !ch) return;
  const r = Math.min(st.clientWidth / cw, st.clientHeight / ch);
  c.style.width = Math.max(1, cw * r) + 'px';
  c.style.height = Math.max(1, ch * r) + 'px';
}

function mirrorError(msg) {
  const o = el('mirror-viewer');
  if (o) { const e = o.querySelector('#mv-err'); e.textContent = msg; e.classList.remove('hidden'); }
  toast(msg, 'err');
}

export function closeViewer(reason) {
  const v = viewer;
  viewer = null;
  const o = el('mirror-viewer');
  if (o) o.classList.add('hidden');
  if (v && v.sess && v.sess.connected) v.sess.ctrl({ t: 'mirror-end', reason });
  if (v && v.dec) { try { v.dec.close(); } catch {} }
  if (reason) log('Просмотр экрана телефона завершён: ' + reason);
}

export function mirrorViewActive() { return !!(viewer && viewer.open); }

// ---------- статистика вьюера ----------
setInterval(() => {
  const o = el('mirror-viewer');
  if (!o || o.classList.contains('hidden') || !viewer) return;
  viewer.fps = viewer._fc; viewer._fc = 0;
  const kbps = Math.round((viewer.bytes * 8) / 1000 / 2); viewer.bytes = 0;
  o.querySelector('#mv-stats').textContent =
    `${viewer.frames} кдр · ${viewer.fps} fps · ${kbps} кбит/с · ping ${viewer.sess?.ping ?? '—'} мс` +
    (viewer.cfg ? ` · ${viewer.cfg.codec}` : '');
}, 2000);

/// для e2e-layout: вьюер без сессии, статичный тестовый кадр
export function demoMirrorView() {
  viewer = viewer || { sess: null, dec: null, cfg: null, frames: 0, bytes: 0, fps: 0, _fc: 0, open: true, control: true };
  openMirrorView(); placeOv();
  const c = el('mv-canvas');
  c.width = 360; c.height = 640;
  const x = c.getContext('2d');
  x.fillStyle = '#16233f'; x.fillRect(0, 0, 360, 640);
  x.fillStyle = '#274b8f'; x.fillRect(0, 0, 360, 90);
  x.fillStyle = '#e8f1ff'; x.font = '20px sans-serif'; x.textAlign = 'center';
  x.fillText('Демо-экран телефона', 180, 330);
  x.fillStyle = '#4ac1ff'; x.fillRect(60, 420, 240, 60);
  fitCanvas();
}

// ===================== e2e-хуки =====================
export function setFakePhone(f) { fakePhone = f; }
export function getMirrorDebug() { return { hostSess, viewer, fakePhone }; }
