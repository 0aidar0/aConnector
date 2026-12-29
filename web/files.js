// Файловый сервис стороны пользователя: провайдер native (программа/помощник) или отладочная память.
// Передача: метаданные по ctrl, кадры со смещением по полосам, опциональное deflate-сжатие.
import { bus, state, log, el, b64u8, u8b64, fmtSize } from './common.js';
import { nativeAvailable, callNative } from './native.js';
import { authorizeAll, quicReady } from './quic.js';

let provider = null;
export const shareState = { active: false, desc: '', writable: false };
const writers = new Map();   // tid -> {sess, path, size, req, recv(ReorderSink)}
const receivers = new Map(); // tid -> {sess, size, sink:{write(off,bytes),done()}, got}

export function fileShareActive() { return !!provider; }

// ---------- сжатие ----------
const NO_COMPRESS = /\.(jpe?g|png|gif|webp|mp4|webm|mov|mkv|avi|mp3|ogg|m4a|flac|wav|zip|7z|rar|gz|bz2|xz|zst|lz4|jar|apk|pdf|woff2?|iso|img)$/i;
export function compressible(name) { return !NO_COMPRESS.test(name || ''); }

async function deflate(u8) {
  const cs = new CompressionStream('deflate-raw');
  const buf = await new Response(new Blob([u8]).stream().pipeThrough(cs)).arrayBuffer();
  return new Uint8Array(buf);
}
async function inflate(u8) {
  const ds = new DecompressionStream('deflate-raw');
  const buf = await new Response(new Blob([u8]).stream().pipeThrough(ds)).arrayBuffer();
  return new Uint8Array(buf);
}

// ---------- отправка: readAt(off,len)->Uint8Array, размазываем по полосам ----------
export async function sendStream(sess, tid, size, readAt, opts) {
  let comp = opts && opts.comp;   // решение о сжатии — один раз на передачу
  let off = 0;
  while (off < size) {
    const CH = sess.chunkSize();
    const len = Math.min(CH, size - off);
    let chunk = await readAt(off, len);
    if (chunk instanceof ArrayBuffer) chunk = new Uint8Array(chunk);
    let flags = off + len >= size ? 1 : 0;
    let payload = chunk;
    if (comp && len > 2048) {
      try {
        const c = await deflate(chunk);
        if (c.byteLength < chunk.byteLength * 0.9) { payload = c; flags |= 2; }
        else comp = false;   // не жмётся — дальше не тратим CPU
      } catch { comp = false; }
    }
    await sess.sendDataFrame(tid, off, payload, flags);
    off += len;
  }
  if (size === 0) await sess.sendDataFrame(tid, 0, null, 1);
}

// ---------- приём: переупорядочивание по смещению + распаковка ----------
class Reorder {
  constructor(sink) { this.sink = sink; this.buf = new Map(); this.next = 0; this.got = 0; this.chain = Promise.resolve(); this.done = false; }
  async push(fr) {
    let payload = fr.payload instanceof Uint8Array ? fr.payload : new Uint8Array(fr.payload);
    if (fr.compressed) payload = await inflate(payload);
    this.buf.set(fr.off, payload);
    // сливаем непрерывные куски
    while (this.buf.has(this.next)) {
      const b = this.buf.get(this.next);
      this.buf.delete(this.next);
      this.next += b.byteLength;
      this.got += b.byteLength;
      const chunk = b, off = this.next - b.byteLength;
      this.chain = this.chain.then(() => this.sink.write(off, chunk));
    }
    if (this.size && this.got >= this.size) { await this.finish(); }
  }
  async finish() {
    if (this.done) return;
    this.done = true;
    await this.chain;
    if (this.sink.done) await this.sink.done();
  }
}

const k = (sess, tid) => sess.id + ':' + tid;

export function registerReceiver(sess, tid, size, sink) {
  const r = new Reorder(sink);
  r.size = size;
  receivers.set(k(sess, tid), { sess, r });
  return r;
}
export function unregisterReceiver(sess, tid) { receivers.delete(k(sess, tid)); }

// кадры от сессии: tid → writers (запись на наш диск) | receivers (склейка)
export async function handleFrame(sess, f) {
  const key = k(sess, f.tid);
  const rec = receivers.get(key);
  if (rec) { await rec.r.push(f); return; }
  const w = writers.get(key);
  if (w) { await w.r.push(f); return; }
  bus.emit('frame-other', sess, f);
}

// ---------- провайдеры ----------
function nativeProvider() {
  return {
    kind: 'native',
    writable: false,
    drives: () => callNative('fs.drives'),
    list: path => callNative('fs.list', { path }),
    stat: path => callNative('fs.stat', { path }),
    read: async (path, off, len) => u8b64((await callNative('fs.read', { path, offset: off, length: len })).data),
    writeAt: (path, off, bytes, trunc, totalSize) =>
      callNative('fs.write', { path, offset: off, data: b64u8(bytes), truncate: !!trunc }),
    mkdir: path => callNative('fs.mkdir', { path }),
    rename: (from, to) => callNative('fs.rename', { from, to }),
    del: (path, rec) => callNative('fs.delete', { path, recursive: rec }),
    pickFolder: async () => (await callNative('fs.pickFolder')).path,
    config: (mode, root, writable) => callNative('fs.config', { mode, root, writable }),
  };
}

// ---------- настройка на стороне пользователя ----------
export async function configureShare(opts) {
  provider = nativeProvider();
  const r = await provider.config(opts.mode, opts.root, opts.writable);
  provider.writable = opts.writable;
  shareState.writable = opts.writable;
  shareState.desc = (opts.mode === 'all' ? 'весь ПК' : opts.mode === 'drive' ? 'диск ' + opts.root : 'папка ' + opts.root) +
    (opts.writable ? ' (запись)' : ' (только чтение)');
  shareState.active = true;
  state.allow.files = true;
  state.caps.files = 'native';
  state.caps.writable = opts.writable;
  authorizeAll(true);   // разрешаем QUIC-запросы уже подключённым сессиям
  log('Доступ к файлам разрешён: ' + shareState.desc);
}

export function revokeShare() {
  provider = null;
  shareState.active = false;
  state.allow.files = false;
  state.caps.files = 'none';
  state.caps.writable = false;
  authorizeAll(false);
  callNative('fs.reset').catch(() => {});
  log('Доступ к файлам отключён.', 'warn');
}

// ---------- обработка запросов (ctrl) ----------
export async function handleFsCtrl(sess, m) {
  switch (m.t) {
    case 'fs': {
      if (m.op === 'read') { serveRead(sess, m.req, (m.args || {}).path); return; }
      try {
        if (!provider) throw new Error('доступ к файлам не настроен');
        const r = await runOp(m.op, m.args || {});
        sess.respond(m.req, r);
        log(sess.nick + ': ' + m.op + ' ' + ((m.args && m.args.path) || ''));
      } catch (e) {
        sess.respondErr(m.req, e);
        log(sess.nick + ': ' + m.op + ' отклонено (' + e.message + ')', 'warn');
      }
      break;
    }
    case 'fsw': { // начало загрузки на наш диск (кадры придут по полосам с tid)
      try {
        if (!provider) throw new Error('доступ к файлам не настроен');
        if (!provider.writable) throw new Error('только чтение');
        const path = m.args.path;
        const w = {
          sess, path, size: m.size, req: m.req,
          r: new Reorder({
            write: async (off, bytes) => provider.writeAt(path, off, bytes, off === 0, m.size),
            done: async () => {
              writers.delete(k(sess, m.tid));
              sess.respond(m.req, { ok: true, size: m.size });
              log(sess.nick + ' загрузил: ' + path + ' (' + fmtSize(m.size) + ')');
            },
          }),
        };
        w.r.size = m.size;
        writers.set(k(sess, m.tid), w);
      } catch (e) { sess.respondErr(m.req, e); }
      break;
    }
    case 'infile': { // файл нам на скачку (чат/телефон/друг)
      bus.emit('incoming-file', sess, m);
      break;
    }
  }
}

async function runOp(op, a) {
  switch (op) {
    case 'drives': return await provider.drives();
    case 'list': return await provider.list(a.path || '/');
    case 'stat': return await provider.stat(a.path);
    case 'mkdir': await provider.mkdir(a.path); return { ok: true };
    case 'rename': await provider.rename(a.from, a.to); return { ok: true };
    case 'delete': await provider.del(a.path, a.recursive); return { ok: true };
  }
  throw new Error('unknown op ' + op);
}

const READ_BLOCK = 1024 * 1024;
export async function serveRead(sess, req, path) {
  try {
    if (!provider) throw new Error('доступ к файлам не настроен');
    const st = await provider.stat(path);
    if (st.isDir) throw new Error('это папка');
    sess.respond(req, { size: st.size, tid: req });
    await sendStream(sess, req, st.size,
      (off, len) => provider.read(path, off, len),
      { comp: compressible(path) });
    log(sess.nick + ' прочитал: ' + path + ' (' + fmtSize(st.size) + ')');
  } catch (e) {
    sess.respondErr(req, e);
    log(sess.nick + ': чтение ' + path + ' отклонено (' + e.message + ')', 'warn');
  }
}

// ---------- универсальные функции для инициатора ----------
// чтение через QUIC (без WebRTC-кадров): запросы readToJs по 8 МБ
async function quicReadAll(sess, path, prog) {
  const st = await sess.request({ t: 'fs', op: 'stat', args: { path } });
  const out = new Uint8Array(st.size);
  const CH = 8 * 1024 * 1024;
  for (let off = 0; off < st.size; off += CH) {
    const r = await callNative('quic.readToJs', {
      peerKey: sess._quicKey, remotePath: path,
      offset: off, len: Math.min(CH, st.size - off),
    });
    out.set(u8b64(r.b64), off);
    if (prog) { prog.max = st.size; prog.value = Math.min(st.size, off + CH); }
  }
  return out;
}

// запись через QUIC: begin_write(size) + write-блоки по 8 МБ
async function quicWriteAll(sess, path, bytes, prog) {
  await callNative('quic.writeFromJs', {
    peerKey: sess._quicKey, remotePath: path, offset: 0, size: bytes.byteLength, bytes: '',
  });
  const CH = 8 * 1024 * 1024;
  for (let off = 0; off < bytes.byteLength; off += CH) {
    await callNative('quic.writeFromJs', {
      peerKey: sess._quicKey, remotePath: path, offset: off,
      bytes: b64u8(bytes.subarray(off, Math.min(off + CH, bytes.byteLength))),
    });
    if (prog) { prog.max = bytes.byteLength; prog.value = Math.min(bytes.byteLength, off + CH); }
  }
}

// чтение файла у собеседника (прогресс prog {value,max})
export function readRemote(sess, path, prog) {
  if (quicReady(sess)) return quicReadAll(sess, path, prog);
  const req = ++sess._reqId;
  let size = 0;
  return new Promise((res, rej) => {
    const parts = new Map(); let got = 0; let out = null;
    const r = registerReceiver(sess, req, 0, {
      write: async (off, bytes) => {
        if (out) out.set(bytes, off); else parts.set(off, bytes);
        got += bytes.byteLength; if (prog) { prog.max = size; prog.value = got; }
      },
      done: async () => {
        unregisterReceiver(sess, req);
        if (!out) { out = new Uint8Array(size); for (const [o, b] of parts) out.set(b, o); }
        res(out);
      },
    });
    r.size = 0; // проставим, когда придёт ответ
    sess._pending.set(req, {
      res: m => {
        size = m.size; r.size = m.size;
        if (size) { out = new Uint8Array(size); for (const [o, b] of parts) { out.set(b, o); } parts.clear(); }
        if (size === 0) { unregisterReceiver(sess, req); res(new Uint8Array(0)); }
        else if (r.got >= size) r.finish();
      },
      rej: e => { unregisterReceiver(sess, req); rej(e); },
    });
    sess.ctrl({ t: 'fs', op: 'read', req, args: { path } });
    setTimeout(() => { if (receivers.delete(k(sess, req))) rej(new Error('timeout')); }, 600000);
  });
}

// запись массива на диск собеседника
export async function writeRemote(sess, path, bytes, prog) {
  if (quicReady(sess)) return quicWriteAll(sess, path, bytes, prog);
  const req = ++sess._reqId;
  const tid = req;
  const size = bytes.byteLength;
  const p = new Promise((res, rej) => sess._pending.set(req, { res, rej }));
  sess.ctrl({ t: 'fsw', req, tid, args: { path }, size });
  // не ждём подтверждения открытия — кадры буферизуются каналом
  let sent = 0;
  await sendStream(sess, tid, size,
    (off, len) => bytes.subarray(off, off + len), { comp: compressible(path) });
  return p;
}

// отправка файла на скачку (без записи на диск): чат/передача файлов
export async function sendFileToPeer(sess, name, bytes, prog) {
  const tid = Math.floor(Math.random() * 0x7ffffff0) + 1;
  sess.ctrl({ t: 'infile', tid, name, size: bytes.byteLength });
  await sendStream(sess, tid, bytes.byteLength,
    (off, len) => bytes.subarray(off, off + len), { comp: compressible(name) });
}

// ---------- отладочный провайдер в памяти (только ?debug=1) ----------
export function useMemoryProvider(initial) {
  const fs = new Map();
  for (const name in (initial || {})) fs.set(name, initial[name] instanceof Uint8Array ? initial[name] : new Uint8Array(initial[name]));
  provider = {
    kind: 'mem',
    writable: true,
    drives: async () => [{ name: '/', label: 'mem' }],
    list: async path => {
      const pref = path === '/' ? '' : path.replace(/^\/+|\/+$/g, '') + '/';
      const seen = new Map();
      for (const p of fs.keys()) {
        if (!p.startsWith(pref)) continue;
        const rest = p.slice(pref.length);
        const i = rest.indexOf('/');
        if (i < 0) seen.set(rest, { name: rest, isDir: false, size: fs.get(p).length, mtime: 0 });
        else if (!seen.has(rest.slice(0, i))) seen.set(rest.slice(0, i), { name: rest.slice(0, i), isDir: true, size: 0, mtime: 0 });
      }
      return [...seen.values()];
    },
    stat: async path => {
      const p = path.replace(/^\/+|\/+$/g, '');
      if (!p) return { name: '/', isDir: true, size: 0, mtime: 0 };
      if (fs.has(p)) return { name: p.split('/').pop(), isDir: false, size: fs.get(p).length, mtime: 0 };
      for (const k of fs.keys()) if (k.startsWith(p + '/')) return { name: p.split('/').pop(), isDir: true, size: 0, mtime: 0 };
      throw new Error('not found');
    },
    read: async (path, off, len) => fs.get(path.replace(/^\/+/, '')).subarray(off, off + len),
    writeAt: async (path, off, bytes, trunc, totalSize) => {
      const p = path.replace(/^\/+/, '');
      let old = fs.get(p);
      if (trunc || !old) {
        // сразу под полный размер — иначе каждый чанк копирует файл заново
        old = new Uint8Array(Math.max(totalSize || 0, off + bytes.byteLength));
        fs.set(p, old);
      } else if (old.length < off + bytes.byteLength) {
        const n = new Uint8Array(off + bytes.byteLength);
        n.set(old); fs.set(p, n); old = n;
      }
      old.set(bytes, off);
    },
    mkdir: async () => {},
    rename: async (from, to) => {
      const f = from.replace(/^\/+/, ''), t = to.replace(/^\/+/, '');
      if (!fs.has(f)) throw new Error('not found');
      fs.set(t, fs.get(f)); fs.delete(f);
    },
    del: async (path) => { fs.delete(path.replace(/^\/+/, '')); },
    pickFolder: async () => null,
    config: async () => ({ ok: true }),
    _dump: () => fs,
  };
  shareState.active = true;
  shareState.writable = true;
  shareState.desc = 'отладочная память';
  state.allow.files = true;
  state.caps.files = 'mem';
  state.caps.writable = true;
  log('DEBUG: включён провайдер памяти.');
}
