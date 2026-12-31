// ICE-конфигурация: TURN-креды через Cloudflare Worker + кэш + фолбэк на STUN.
import { ICE_URL, SIGNAL_URL } from './config.js';
import { bus } from './common.js';

const DEF_STUN = [
  'stun:stun.cloudflare.com:3478',
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
];
const CACHE_KEY = 'ice-cache';        // {exp, iceServers}
const REFRESH_LEFT_MS = 30 * 60e3;    // фоновое обновление, когда осталось <30 мин
const FETCH_MS = 4000;

let mem = null;        // {exp, iceServers} | null
let refreshT = null, refreshing = null;

// базовый URL воркера для назначения kind ('ice' | 'signal'); '' = не настроен
export function workerUrl(kind) {
  const o = (localStorage.getItem('worker-url') || '').trim();
  if (o) return o.replace(/\/+$/, '');
  const c = kind === 'signal' ? SIGNAL_URL : ICE_URL;
  return (c || '').trim().replace(/\/+$/, '');
}

function manualTurn() {
  const u = (localStorage.getItem('turn-url') || '').trim();
  if (!u) return null;
  const s = { urls: u };
  const user = localStorage.getItem('turn-user') || '';
  const pass = localStorage.getItem('turn-pass') || '';
  if (user) s.username = user;
  if (pass) s.credential = pass;
  return s;
}

function defaults() {
  const out = DEF_STUN.map(u => ({ urls: u }));
  const t = manualTurn();
  if (t) out.push(t);
  return out;
}

// нормализация: строка url или объект {urls,username,credential}
function buildServers(list) {
  const out = [];
  for (const it of list) {
    if (typeof it === 'string') { out.push({ urls: it }); continue; }
    if (it && it.urls) {
      const s = { urls: it.urls };
      if (it.username) s.username = it.username;
      if (it.credential) s.credential = it.credential;
      out.push(s);
    }
  }
  return out;
}

function cacheGet() {
  if (mem && mem.exp > Date.now()) return mem;
  try {
    const c = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
    if (c && c.exp > Date.now() && Array.isArray(c.iceServers)) { mem = c; return c; }
  } catch {}
  return null;
}

async function fetchIce() {
  const w = workerUrl('ice');
  if (!w) throw new Error('no worker');
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), FETCH_MS);
  try {
    const r = await fetch(w + '/ice', { signal: ctl.signal, cache: 'no-store' });
    if (!r.ok) throw new Error('ice ' + r.status);
    const j = await r.json();
    if (!Array.isArray(j.iceServers)) throw new Error('bad ice response');
    const ttl = Math.min(Math.max(Number(j.ttl) || 3600, 5), 86400);
    mem = { exp: Date.now() + ttl * 1000, iceServers: j.iceServers };
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(mem)); } catch {}
    return mem;
  } finally { clearTimeout(t); }
}

// ждать до старта сессий; в худшем случае ~4 с, дальше — кэш/дефолты
export async function initIce() {
  try {
    await Promise.race([
      fetchIce(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('ice timeout')), FETCH_MS)),
    ]);
  } catch {}
  scheduleRefresh();
}

// принудительное обновление (смена worker-url / проверка) — обновит и живые pc
export async function refreshIce() {
  try { await fetchIce(); } catch {}
  scheduleRefresh();
  bus.emit('ice-updated');
}

// синхронно: то, что идёт в RTCPeerConnection
export function iceConfig() {
  const c = cacheGet();
  let servers = c ? buildServers(c.iceServers) : defaults();
  if (c) { const t = manualTurn(); if (t) servers.push(t); }
  scheduleRefresh();
  return {
    iceServers: servers,
    iceTransportPolicy: localStorage.getItem('turn-only') === '1' ? 'relay' : 'all',
    iceCandidatePoolSize: 2,
  };
}

// для UI: есть ли живой TURN (ручной или из кэша воркера) и до какого времени
export function turnConfigured() {
  if (manualTurn()) return { on: true, until: null };
  const c = cacheGet();
  if (c) {
    const has = c.iceServers.some(s =>
      String(typeof s === 'string' ? s : (s && s.urls) || '').startsWith('turn'));
    if (has) {
      const until = new Date(c.exp)
        .toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
      return { on: true, until };
    }
  }
  return { on: false };
}

function scheduleRefresh() {
  if (refreshing || refreshT != null || !workerUrl('ice')) return;
  const left = mem ? mem.exp - Date.now() : 0;
  const wait = Math.max(left - REFRESH_LEFT_MS, 1000);
  refreshT = setTimeout(async () => {
    refreshT = null;
    refreshing = (async () => {
      try { await fetchIce(); bus.emit('ice-updated'); }
      catch { /* попробует снова при следующем scheduleRefresh */ }
      finally { refreshing = null; scheduleRefresh(); }
    })();
  }, wait);
}
