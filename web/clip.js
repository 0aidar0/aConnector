// Буфер обмена: у пользователя (native watcher / браузерный fallback),
// у админа: отправить свой / получить чужой / общий буфер на пользователя.
import { bus, state, log, el, esc } from './common.js';
import { nativeAvailable, callNative, onNative } from './native.js';

let autoSync = new Set();     // session.id, для которых включён общий буфер (на стороне админа — цели)
let userAuto = false;         // на стороне пользователя
let lastSig = null;
let fallbackTimer = null;
let pendingWrite = null;

export function initClip() {
  bus.on('ctrl', onCtrl);

  onNative('clip', d => {
    if (!nativeAvailable()) return; // helper может подключиться позже
    if (state.role !== 'admin' && (userAuto || state.allow.clip)) forwardClip(d.kind, d.data);
    else addHistory(d.kind, d.data, 'местный');
  });
  fallbackTimer = setInterval(() => { if (!nativeAvailable() || state.platform === 'android') pollBrowser(); }, 1500);
  window.addEventListener('focus', () => { if (!nativeAvailable() || state.platform === 'android') pollBrowser(); });
  document.addEventListener('visibilitychange', () => {
    // Android: системный буфер читаем только на переднем плане
    if (document.visibilityState === 'visible' && state.platform === 'android') pollBrowser();
  });

  el('clip-enabled') && (el('clip-enabled').onchange = e => { userAuto = e.target.checked; });
}

// ---------- общие отправки ----------
function forwardClip(kind, data) {
  const sig = kind + ':' + (data || '').length + ':' + (data || '').slice(0, 64);
  if (sig === lastSig) return;
  lastSig = sig;
  for (const sess of state.sessions.values())
    if (sess.connected) sess.ctrl({ t: 'clip', kind, data });
}

function onCtrl(sess, m) {
  switch (m.t) {
    case 'clip': // пришёл чужой буфер
      lastSig = m.kind + ':' + (m.data || '').length + ':' + (m.data || '').slice(0, 64);
      if (state.role !== 'admin') setLocalClip(m.kind, m.data);
      addHistory(m.kind, m.data, '← ' + sess.nick);
      break;
    case 'clip-set':
      setLocalClip(m.kind, m.data);
      log('Буфер обмена установлен удалённо.');
      break;
    case 'clip-auto':
      userAuto = !!m.on;
      log('Общий буфер обмена: ' + (userAuto ? 'включён админом' : 'выключен'));
      break;
  }
}

export async function sendMyClip(sess) {
  try {
    const c = await getLocalClip();
    if (!c) { log('Буфер пуст или недоступен.', 'warn'); return; }
    sess.ctrl({ t: 'clip', kind: c.kind, data: c.data });
    log('Буфер отправлен → ' + sess.nick);
  } catch (e) { log('Буфер: ' + e.message, 'warn'); }
}

export async function requestClip(sess) {
  try {
    const c = await sess.request({ t: 'clip-get' });
    if (c && c.kind !== 'none') {
      setLocalClip(c.kind, c.data);
      addHistory(c.kind, c.data, '← ' + sess.nick);
      log('Получен буфер от ' + sess.nick);
    } else log('У ' + sess.nick + ' буфер пуст.', 'warn');
  } catch (e) { log('Буфер: ' + e.message, 'warn'); }
}

export function setAutoSync(sess, on) {
  if (on) autoSync.add(sess.id); else autoSync.delete(sess.id);
  sess.ctrl({ t: 'clip-auto', on });
}

export function isAutoSync(sess) { return autoSync.has(sess.id); }

// пользовательский ответ на clip-get обрабатывается в app.js через userHandlers
export async function getLocalClip() {
  // на Android нативный буфер — память ядра; системный читаем через браузерный API
  if (nativeAvailable() && state.platform !== 'android') return await callNative('clip.get');
  if (document.hasFocus()) {
    try {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        if (item.types.includes('image/png')) {
          const blob = await item.getType('image/png');
          const buf = await blob.arrayBuffer();
          if (buf.byteLength <= 20 * 1024 * 1024)
            return { kind: 'image', data: btoa(String.fromCharCode(...new Uint8Array(buf))) };
        }
        if (item.types.includes('text/plain'))
          return { kind: 'text', data: await (await item.getType('text/plain')).text() };
      }
    } catch {}
  }
  return null;
}

async function setLocalClip(kind, data) {
  if (nativeAvailable() && state.platform !== 'android') { callNative('clip.set', { kind, data }).catch(() => {}); return; }
  try {
    if (kind === 'text') await navigator.clipboard.writeText(data);
    else {
      const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': new Blob([bytes], { type: 'image/png' }) })]);
    }
  } catch {
    pendingWrite = { kind, data };
    el('clip-apply').classList.remove('hidden');
    el('clip-apply').onclick = async () => {
      el('clip-apply').classList.add('hidden');
      if (pendingWrite) await setLocalClip(pendingWrite.kind, pendingWrite.data);
      pendingWrite = null;
    };
  }
}

async function pollBrowser() {
  if (state.role !== 'admin' && !(userAuto || state.allow.clip)) return;
  if (state.role === 'admin' && !autoSync.size) return;
  if (!document.hasFocus()) return;
  try {
    const c = await getLocalClip();
    if (!c || !c.data) return;
    const sig = c.kind + ':' + c.data.length + ':' + c.data.slice(0, 64);
    if (sig === lastSig) return;
    lastSig = sig;
    if (state.role !== 'admin') forwardClip(c.kind, c.data);
    else for (const id of autoSync) {
      const sess = state.sessions.get(id);
      if (sess && sess.connected) sess.ctrl({ t: 'clip', kind: c.kind, data: c.data });
    }
    addHistory(c.kind, c.data, 'местный');
  } catch {}
}

const history = [];
function addHistory(kind, data, who) {
  history.unshift({ kind, data, who });
  history.length = Math.min(history.length, 20);
  const ul = el('clip-history');
  if (!ul) return;
  ul.innerHTML = '';
  for (const h of history) {
    const li = document.createElement('li');
    if (h.kind === 'image') {
      const img = document.createElement('img');
      img.src = 'data:image/png;base64,' + h.data;
      li.appendChild(img);
      li.appendChild(document.createTextNode(h.who + ' · изображение'));
    } else {
      li.textContent = '[' + h.who + '] ' + String(h.data).slice(0, 120);
    }
    li.onclick = () => setLocalClip(h.kind, h.data);
    ul.appendChild(li);
  }
}
