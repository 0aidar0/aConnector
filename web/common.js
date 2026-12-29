// Общие утилиты, шина событий, журнал.

export const bus = {
  _h: {},
  on(ev, fn) { (this._h[ev] = this._h[ev] || []).push(fn); },
  emit(ev, ...a) { (this._h[ev] || []).forEach(f => { try { f(...a); } catch (e) { console.error(e); } }); }
};

export const state = {
  nick: localStorage.getItem('nick') || 'Я',
  role: null,              // 'admin' | 'user' | 'friend'
  sessions: new Map(),     // id -> Session (у админа/друзей много)
  roomCode: null,
  myId: null,              // 9-значный ID друзей
  isNative: false,
  nativeKind: null,        // 'webview' | 'helper' | null
  caps: {},                // мои возможности
  device: 'desktop',
  // мои разрешения как у пользователя (что я разрешаю админу)
  allow: { files: false, screen: false, control: false, clip: false },
  settings: {
    particles: localStorage.getItem('set-particles') !== '0',
    lanes: Math.min(8, Math.max(1, +localStorage.getItem('set-lanes') || 4)),
  },
};

// Страница релизов GitHub: на сайте github.io выводим из адреса
// (<user>.github.io[/repo] → github.com/<user>/<repo>), в Tauri-приложении —
// из rpc app.releases (подставляется при сборке из GITHUB_REPOSITORY).
// null → ссылки на скачивание прячем.
export function deriveReleasesUrl() {
  const m = location.hostname.match(/^([a-z0-9-]+)\.github\.io$/i);
  if (!m) return null;
  const seg = location.pathname.split('/').filter(Boolean)[0];
  const repo = seg || (m[1] + '.github.io');
  return 'https://github.com/' + m[1] + '/' + repo + '/releases/latest';
}
export function releasesUrl() { return state.releasesUrl || deriveReleasesUrl(); }
export function downloadUrl(asset) {
  const u = releasesUrl();
  return u ? u + '/download/' + asset : null;
}
export function isLite() { return !state.nativeKind; }

// ---------- белые частицы (солнце и небо) ----------
export function startParticles() {
  const cv = document.getElementById('particles');
  if (!cv) return;
  const ctx = cv.getContext('2d');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let W, H, pts = [], running = false, raf = 0;
  function resize() {
    W = cv.width = innerWidth; H = cv.height = innerHeight;
    pts = [];
    const n = Math.min(80, Math.floor(W * H / 25000));
    for (let i = 0; i < n; i++) pts.push({
      x: Math.random() * W, y: Math.random() * H,
      r: 1 + Math.random() * 2.5, vy: -(0.08 + Math.random() * 0.3),
      vx: (Math.random() - 0.5) * 0.15, a: 0.25 + Math.random() * 0.55
    });
  }
  function tick() {
    if (!running) return;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#fff';
    for (const p of pts) {
      p.y += p.vy; p.x += p.vx;
      if (p.y < -5) { p.y = H + 5; p.x = Math.random() * W; }
      if (p.x < -5) p.x = W + 5; if (p.x > W + 5) p.x = -5;
      ctx.globalAlpha = p.a;
      ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, 7); ctx.fill();
    }
    ctx.globalAlpha = 1;
    raf = requestAnimationFrame(tick);
  }
  function update() {
    const want = state.settings.particles && !reduced && !document.hidden &&
      document.getElementById('viewer-wrap').classList.contains('hidden');
    if (want && !running) { running = true; tick(); }
    if (!want && running) { running = false; cancelAnimationFrame(raf); ctx.clearRect(0, 0, W, H); }
  }
  resize();
  addEventListener('resize', resize);
  document.addEventListener('visibilitychange', update);
  setInterval(update, 1000);
  update();
}

// ---------- IndexedDB (мини-обёртка) ----------
export function idb(name, store) {
  return new Promise((res, rej) => {
    const r = indexedDB.open(name, 3);
    r.onupgradeneeded = () => {
      if (!r.result.objectStoreNames.contains(store))
        r.result.createObjectStore(store, { autoIncrement: true });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
export function idbPut(dbP, store, val, key) {
  return dbP.then(db => new Promise((res, rej) => {
    const tx = db.transaction(store, 'readwrite').objectStore(store);
    const r = key === undefined ? tx.put(val) : tx.put(val, key);
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
}
export function idbGet(dbP, store, key) {
  return dbP.then(db => new Promise((res, rej) => {
    const r = db.transaction(store).objectStore(store).get(key);
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
}
export function idbAll(dbP, store) {
  return dbP.then(db => new Promise((res, rej) => {
    const r = db.transaction(store).objectStore(store).getAll();
    r.onsuccess = () => res(r.result || []); r.onerror = () => rej(r.error);
  }));
}

export function log(msg, cls) {
  const li = document.createElement('li');
  if (cls) li.className = cls;
  const t = document.createElement('span');
  t.className = 't';
  t.textContent = new Date().toLocaleTimeString('ru-RU');
  li.appendChild(t);
  li.appendChild(document.createTextNode(msg));
  console.log(msg);
  for (const id of ['log', 'log-u', 'log-f', 'activity-log']) {
    const ul = document.getElementById(id);
    if (!ul) continue;
    ul.prepend(li.cloneNode(true));
    while (ul.children.length > 300) ul.lastChild.remove();
  }
}

export function fmtSize(n) {
  if (n == null || isNaN(n)) return '—';
  const u = ['Б', 'КБ', 'МБ', 'ГБ'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return n.toFixed(i ? 1 : 0) + ' ' + u[i];
}

export function el(id) { return document.getElementById(id); }

export function esc(s) {
  return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

// --- коды ручного подключения: JSON -> deflate-raw -> base64url ---
export async function encodeCode(obj) {
  const raw = new TextEncoder().encode(JSON.stringify(obj));
  const cs = new CompressionStream('deflate-raw');
  const buf = await new Response(new Blob([raw]).stream().pipeThrough(cs)).arrayBuffer();
  return b64u8(new Uint8Array(buf)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function decodeCode(str) {
  const b64 = str.trim().replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64);
  const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
  const ds = new DecompressionStream('deflate-raw');
  const out = await new Response(new Blob([bytes]).stream().pipeThrough(ds)).arrayBuffer();
  return JSON.parse(new TextDecoder().decode(out));
}

export function b64u8(bytes) {
  let bin = '';
  bytes.forEach(b => bin += String.fromCharCode(b));
  return btoa(bin);
}

export function u8b64(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function detectDevice() {
  const ua = navigator.userAgent;
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return 'phone';
  return 'desktop';
}

// ---------- тосты (уведомления, стек внизу справа) ----------
export function toast(msg, cls) {
  let box = document.getElementById('toasts');
  if (!box) {
    box = document.createElement('div');
    box.id = 'toasts';
    document.body.appendChild(box);
  }
  const t = document.createElement('div');
  t.className = 'toast' + (cls ? ' ' + cls : '');
  t.textContent = msg;
  box.appendChild(t);
  requestAnimationFrame(() => t.classList.add('in'));
  setTimeout(() => { t.classList.remove('in'); t.classList.add('out'); }, 3600);
  setTimeout(() => t.remove(), 4100);
}
