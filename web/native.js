// Мост к нативной части: 'webview' (программа aConnector) | 'helper' (aConnectorHelper по WS) | null (нет).
import { bus, state, log } from './common.js';

// ?hport=N — переопределение порта помощника (эмулированная тестовая среда)
export const HELPER_PORT = parseInt(new URLSearchParams(location.search).get('hport') || '47800', 10);
let backend = null;          // 'webview' | 'tauri' | 'helper'
let helperWs = null;
let helperConnected = false;
let idc = 0;
const pending = new Map();
const handlers = {};

function dispatch(m) {
  if (m && m.id !== undefined) {
    const p = pending.get(m.id);
    if (p) { pending.delete(m.id); m.ok ? p.res(m.result) : p.rej(new Error(m.error || 'native error')); }
  } else if (m && m.ev) {
    (handlers[m.ev] || []).forEach(f => { try { f(m.data); } catch (e) { console.error(e); } });
    bus.emit('native-' + m.ev, m.data);
  }
}

// ---------- WebView2 / Tauri ----------
export const isWebview = !!(window.chrome && window.chrome.webview);
function tauriPresent() {
  return !!(window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke);
}
// __TAURI__ может быть инъектирован позже загрузки модулей — ждём.
// ВАЖНО: внутри Tauri тоже есть chrome.webview — tauri проверяем первым.
export async function ensureBackend(maxMs) {
  // обычный браузер — сразу выходим (нет webview-моста и tauri-маркеров)
  if (!isWebview && !('__TAURI_INTERNALS__' in window) && !('__TAURI__' in window)) return null;
  for (let t = 0; t < maxMs; t += 250) {
    if (tauriPresent()) {
      backend = 'tauri';
      state.nativeKind = 'tauri';
      window.__TAURI__.event.listen('native-ev', e => dispatch(e.payload));
      return 'tauri';
    }
    if (isWebview && t >= 1500) { // даём __TAURI__ шанс появиться
      backend = 'webview';
      state.nativeKind = 'webview';
      window.chrome.webview.addEventListener('message', e => dispatch(e.data));
      return 'webview';
    }
    await new Promise(r => setTimeout(r, 250));
  }
  if (isWebview) {
    backend = 'webview';
    state.nativeKind = 'webview';
    window.chrome.webview.addEventListener('message', e => dispatch(e.data));
    return 'webview';
  }
  return null;
}
export const isTauri = tauriPresent();
if (isTauri) {
  backend = 'tauri';
  state.nativeKind = 'tauri';
  window.__TAURI__.event.listen('native-ev', e => dispatch(e.payload));
} else if (isWebview && !('__TAURI_INTERNALS__' in window)) {
  // chrome.webview может существовать и в Tauri — если объект tauri только
  // ещё не инъектирован, backend назначит ensureBackend
  backend = 'webview';
  state.nativeKind = 'webview';
  window.chrome.webview.addEventListener('message', e => dispatch(e.data));
}

// ---------- помощник по WS ----------
export function connectHelper(silent) {
  return new Promise(resolve => {
    if (isWebview || tauriPresent()) return resolve(true);
    if (helperWs && helperWs.readyState === WebSocket.OPEN) return resolve(true);
    try {
      const ws = new WebSocket('ws://127.0.0.1:' + HELPER_PORT + '/ws');
      const to = setTimeout(() => { try { ws.close(); } catch {} resolve(false); }, 4000);
      ws.onopen = () => {
        clearTimeout(to);
        helperWs = ws;
        helperConnected = true;
        backend = 'helper';
        state.nativeKind = 'helper';
        ws.onmessage = e => { try { dispatch(JSON.parse(e.data)); } catch {} };
        ws.onclose = () => {
          helperConnected = false;
          if (backend === 'helper') { backend = null; state.nativeKind = null; }
          bus.emit('native-lost');
          if (!silent) log('Помощник отключился.', 'warn');
        };
        log('Помощник aConnector подключён.');
        bus.emit('native-found', 'helper');
        detectPlatform();
        resolve(true);
      };
      ws.onerror = () => { clearTimeout(to); resolve(false); };
    } catch { resolve(false); }
  });
}

export function nativeKind() { return backend; }

// Целевая ОС нативной части: 'windows' | 'android' (app.platform rpc).
// Выставляется в state.platform; влияет на caps и UI (буфер только на переднем
// плане, нет экрана/управления/автозапуска на телефоне).
export async function detectPlatform() {
  if (!nativeAvailable()) { state.platform = null; return null; }
  try {
    const r = await callNative('app.platform');
    state.platform = (r && r.platform) || null;
  } catch { state.platform = null; }
  try {
    const r2 = await callNative('app.releases');
    state.releasesUrl = (r2 && r2.url) || null;
    bus.emit('releases', state.releasesUrl);
  } catch { state.releasesUrl = null; }
  bus.emit('platform', state.platform);
  return state.platform;
}
export function nativeAvailable() {
  return backend === 'webview' || backend === 'tauri' || (backend === 'helper' && helperConnected);
}
// совместимость со старым кодом
export const isNative = isWebview;

function sendRaw(obj) {
  if (backend === 'tauri') {
    window.__TAURI__.core.invoke('rpc', { op: obj.op, args: obj.args })
      .then(result => dispatch({ id: obj.id, ok: true, result }))
      .catch(error => dispatch({ id: obj.id, ok: false, error: String(error) }));
    return;
  }
  if (backend === 'webview') window.chrome.webview.postMessage(obj);
  else if (backend === 'helper') helperWs.send(JSON.stringify(obj));
  else throw new Error('no native');
}

export function callNative(op, args) {
  return new Promise((res, rej) => {
    if (!nativeAvailable()) return rej(new Error('no native'));
    const id = ++idc;
    pending.set(id, { res, rej });
    try { sendRaw({ id, op, args: args || {} }); }
    catch (e) { pending.delete(id); return rej(e); }
    setTimeout(() => { if (pending.delete(id)) rej(new Error('native timeout')); }, 60000);
  });
}

export function onNative(ev, fn) {
  (handlers[ev] = handlers[ev] || []).push(fn);
}

export async function nativePing() {
  try {
    detectPlatform();
    const r = await callNative('ping');
    log('Нативный мост: ' + (r && r.app ? r.app : 'ok') + (r && r.helper ? ' (помощник)' : ''));
    callNative('app.log', { msg: 'getDisplayMedia=' + typeof navigator.mediaDevices.getDisplayMedia });
    return r;
  } catch (e) {
    log('Нативный мост недоступен: ' + e.message, 'warn');
    return null;
  }
}

// ---------- навигация между окнами (главная <-> комната) ----------
// Пробрасываем параметры тестовой среды (signal/hport/debug) между страницами.
function carryParams() {
  const q = new URLSearchParams(location.search);
  const keep = new URLSearchParams();
  for (const k of ['signal', 'hport', 'debug']) if (q.get(k) != null) keep.set(k, q.get(k));
  return keep;
}
export function roomUrl(mode, room) {
  const p = carryParams();
  p.set('mode', mode);
  if (room) p.set('room', room);
  return 'room.html?' + p.toString();
}
export function indexUrl() {
  const p = carryParams();
  const s = p.toString();
  return 'index.html' + (s ? '?' + s : '');
}
export function openRoom(mode, room) {
  const url = roomUrl(mode, room);
  if (tauriPresent()) {
    const title = 'aConnector — комната' + (room ? ' ' + room : '');
    const p = new URLSearchParams({ mode }); if (room) p.set('room', room);
    window.__TAURI__.core.invoke('open_room', { url: 'room.html?' + p.toString(), title })
      .catch(e => log('Окно комнаты: ' + e, 'err'));
    return;
  }
  const w = window.open(url, '_blank');
  if (!w) location.href = url;
}
export function goHome() {
  if (tauriPresent() && document.body.dataset.page === 'room') { window.close(); return; }
  location.href = indexUrl();
}
