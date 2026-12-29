// Файловый менеджер: панели по собеседникам, навигация, редактор, превью, загрузка.
// Передача кадров — через files.js (полосы + смещения), здесь только UI и вызовы.
import { bus, state, log, el, esc, fmtSize } from './common.js';
import { inputModal } from './remote.js';
import { readRemote, writeRemote, registerReceiver } from './files.js';

const panels = new Map();
export const receivedFiles = []; // {name, blob, from}

export function initFileman() {
  bus.on('session-connected', () => renderPanels());
  bus.on('session-closed', sess => { removePanel(sess); });
  bus.on('incoming-file', (sess, m) => {
    // приём файла «на скачку»: {t:'infile', tid, name, size}
    const parts = new Map(); let got = 0;
    registerReceiver(sess, m.tid, m.size, {
      write: async (off, bytes) => { parts.set(off, bytes); got += bytes.byteLength; },
      done: async () => {
        const out = new Uint8Array(got);
        for (const [o, b] of parts) out.set(b, o);
        receivedFiles.push({ name: m.name, blob: new Blob([out]), from: sess.nick });
        log('Получен файл от ' + sess.nick + ': ' + m.name + ' (' + fmtSize(out.length) + ')');
        bus.emit('received-files');
      },
    });
    if (m.size === 0) receivedFiles.push({ name: m.name, blob: new Blob([]), from: sess.nick });
  });
}

export function renderPanels() {
  const box = el('fm-panels');
  if (!box) return;
  box.innerHTML = '';
  for (const sess of state.sessions.values()) {
    if (!sess.connected) continue;
    if (!(sess.caps.files === 'native' || sess.caps.files === 'mem')) continue;
    box.appendChild(makePanel(sess));
  }
  if (!box.children.length)
    box.innerHTML = '<p class="hint">Нет собеседников с доступом к файлам.</p>';
}

function removePanel(sess) {
  const p = panels.get(sess.id);
  if (p) { p.el.remove(); panels.delete(sess.id); }
}

function makePanel(sess) {
  const div = document.createElement('div');
  div.className = 'fm-panel card';
  div.innerHTML = `
    <div class="fm-head">
      <b>${esc(sess.nick)}</b>
      <span class="pill">${esc(sess.caps.files)}</span>
      <span class="pill">${sess.transport === 'quic' ? 'QUIC' : 'WebRTC'}</span>
      <span class="fm-crumbs"></span>
    </div>
    <div class="fm-body"></div>
    <div class="fm-foot hint"></div>`;
  const p = { el: div, cwd: '/', sess, sort: 'name' };
  panels.set(sess.id, p);
  div.addEventListener('dragover', e => e.preventDefault());
  div.addEventListener('drop', e => { e.preventDefault(); uploadFiles(sess, p, e.dataTransfer.files); });
  navigate(p, sess.caps.files === 'native' ? null : '/');
  return div;
}

async function navigate(p, path) {
  const sess = p.sess;
  if (path === null) {
    try {
      const drives = await sess.request({ t: 'fs', op: 'drives' });
      renderDrives(p, drives);
    } catch (e) { foot(p, 'Ошибка: ' + e.message); }
    return;
  }
  p.cwd = path;
  try {
    const list = await sess.request({ t: 'fs', op: 'list', args: { path } });
    renderList(p, list);
  } catch (e) { foot(p, 'Ошибка: ' + e.message); }
}

function foot(p, s) { p.el.querySelector('.fm-foot').textContent = s; }

function footProg(p, name) {
  const f = p.el.querySelector('.fm-foot');
  f.innerHTML = `<span class="prog-name" title="${esc(name)}">${esc(name)}</span> <progress max="1" value="0"></progress> <span class="prog-pct">0%</span>`;
  const pr = f.querySelector('progress'), pct = f.querySelector('.prog-pct');
  // files.js ожидает объект со свойствами max/value
  return {
    _max: 1,
    set max(v) { this._max = v || 1; pr.max = this._max; },
    get max() { return this._max; },
    set value(v) { pr.value = v; pct.textContent = Math.round(100 * v / this._max) + '%'; },
    get value() { return pr.value; },
  };
}

function crumbs(p) {
  const c = p.el.querySelector('.fm-crumbs');
  c.innerHTML = '';
  const mk = (label, path) => {
    const a = document.createElement('a');
    a.href = '#'; a.textContent = label;
    a.onclick = e => { e.preventDefault(); navigate(p, path); };
    c.appendChild(a);
  };
  if (p.sess.caps.files === 'native') mk('ПК', null);
  const parts = (p.cwd || '/').split('/').filter(Boolean);
  mk('/', '/');
  let acc = '';
  parts.forEach(part => {
    c.appendChild(document.createTextNode(' / '));
    acc += '/' + part;
    mk(part, acc);
  });
}

function renderDrives(p, drives) {
  p.cwd = null;
  crumbs(p);
  const body = p.el.querySelector('.fm-body');
  body.innerHTML = '';
  drives.forEach(d => {
    const b = document.createElement('button');
    b.className = 'drive';
    b.textContent = d.name + (d.label ? ' ' + d.label : '');
    b.onclick = () => navigate(p, d.name);
    body.appendChild(b);
  });
}

function renderList(p, list) {
  crumbs(p);
  const body = p.el.querySelector('.fm-body');
  const canWrite = !!p.sess.caps.writable;
  const rows = list.slice().sort((a, b) =>
    (b.isDir - a.isDir) || a.name.localeCompare(b.name, 'ru'));
  let html = `<table class="fm-table"><thead><tr><th>Имя</th><th>Размер</th><th>Изменён</th><th></th></tr></thead><tbody>`;
  for (const it of rows) {
    const full = (p.cwd === '/' ? '' : p.cwd) + '/' + it.name;
    html += `<tr data-p="${esc(full)}" data-dir="${it.isDir ? 1 : 0}" data-name="${esc(it.name)}">
      <td class="fm-name" title="${esc(it.name)}">${it.isDir ? '[папка] ' : ''}${esc(it.name)}</td>
      <td>${it.isDir ? '—' : fmtSize(it.size)}</td>
      <td>${it.mtime ? new Date(it.mtime).toLocaleString('ru-RU') : '—'}</td>
      <td class="fm-acts">
        <button class="a-dl" title="Скачать/открыть">⤓</button>
        ${canWrite ? `<button class="a-rn" title="Переименовать">✎</button>
        <button class="a-del" title="Удалить">✕</button>` : ''}
      </td></tr>`;
  }
  html += '</tbody></table>';
  if (canWrite) html += `<div class="row"><button class="a-mkdir">+ Папка</button><button class="a-upload">Загрузить файлы</button>
    <input type="file" multiple class="upl hidden"></div>`;
  body.innerHTML = html;
  foot(p, list.length + ' элементов' + (canWrite ? '' : ' · только чтение'));

  body.querySelectorAll('tr[data-p]').forEach(tr => {
    const path = tr.dataset.p, isDir = tr.dataset.dir === '1', name = tr.dataset.name;
    tr.querySelector('.fm-name').onclick = () => isDir ? navigate(p, path) : openFile(p, p.sess, path, name);
    tr.querySelector('.a-dl').onclick = () => isDir ? navigate(p, path) : downloadFile(p, p.sess, path, name);
    const rn = tr.querySelector('.a-rn');
    if (rn) rn.onclick = async () => {
      const nn = await inputModal('Новое имя:', name);
      if (!nn || nn === name) return;
      const to = (p.cwd === '/' ? '' : p.cwd) + '/' + nn;
      try { await p.sess.request({ t: 'fs', op: 'rename', args: { from: path, to } }); navigate(p, p.cwd); }
      catch (e) { foot(p, 'Ошибка: ' + e.message); }
    };
    const del = tr.querySelector('.a-del');
    if (del) del.onclick = async () => {
      if (!confirm('Удалить ' + path + '?')) return;
      try { await p.sess.request({ t: 'fs', op: 'delete', args: { path, recursive: isDir } }); navigate(p, p.cwd); }
      catch (e) { foot(p, 'Ошибка: ' + e.message); }
    };
  });
  const mk = body.querySelector('.a-mkdir');
  if (mk) mk.onclick = async () => {
    const n = await inputModal('Имя папки:', '');
    if (!n) return;
    try {
      await p.sess.request({ t: 'fs', op: 'mkdir', args: { path: (p.cwd === '/' ? '' : p.cwd) + '/' + n } });
      navigate(p, p.cwd);
    } catch (e) { foot(p, 'Ошибка: ' + e.message); }
  };
  const up = body.querySelector('.a-upload');
  if (up) {
    const inp = body.querySelector('.upl');
    up.onclick = () => inp.click();
    inp.onchange = () => uploadFiles(p.sess, p, inp.files);
  }
}

const TEXT_EXT = /\.(txt|md|json|js|css|html|xml|csv|log|ini|yml|yaml|ps1|bat|cs|py|ts|svg|sh|conf|cfg)$/i;
const IMG_EXT = /\.(png|jpe?g|gif|webp|bmp|ico)$/i;
const VID_EXT = /\.(mp4|webm|mov|mkv)$/i;
const AUD_EXT = /\.(mp3|wav|ogg|m4a|flac)$/i;

async function openFile(p, sess, path, name) {
  try {
    const data = await readRemote(sess, path, footProg(p, name));
    if (TEXT_EXT.test(name) || data.byteLength < 200 * 1024 && isText(data)) {
      openEditor(sess, path, name, new TextDecoder().decode(data));
      return;
    }
    if (IMG_EXT.test(name)) previewBlob(path, name, new Blob([data], { type: mime(name) }));
    else if (VID_EXT.test(name) || AUD_EXT.test(name) || /\.pdf$/i.test(name))
      previewBlob(path, name, new Blob([data], { type: mime(name) }));
    else downloadBlob(name, new Blob([data]));
  } catch (e) { log('Открыть ' + path + ': ' + e.message, 'err'); }
}

function isText(u8) {
  const n = Math.min(u8.length, 512);
  for (let i = 0; i < n; i++) if (u8[i] === 0) return false;
  return true;
}

function mime(name) {
  const e = name.split('.').pop().toLowerCase();
  return { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    bmp: 'image/bmp', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska',
    mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac',
    pdf: 'application/pdf', svg: 'image/svg+xml' }[e] || 'application/octet-stream';
}

function downloadBlob(name, blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
export { downloadBlob };

async function downloadFile(p, sess, path, name) {
  try {
    const data = await readRemote(sess, path, footProg(p, name));
    downloadBlob(name, new Blob([data]));
    log('Скачан ' + name + ' (' + fmtSize(data.byteLength) + ')');
  } catch (e) { log('Скачать ' + path + ': ' + e.message, 'err'); }
}

function previewBlob(path, name, blob) {
  const url = URL.createObjectURL(blob);
  const w = modal(`
    <h3>${esc(name)}</h3>
    <div class="pv"></div>
    <div class="row"><button class="dl">Скачать</button><button class="x">Закрыть</button></div>`);
  const pv = w.querySelector('.pv');
  const t = blob.type;
  if (t.startsWith('image/')) pv.innerHTML = `<img src="${url}" style="max-width:100%">`;
  else if (t.startsWith('video/')) pv.innerHTML = `<video src="${url}" controls style="max-width:100%"></video>`;
  else if (t.startsWith('audio/')) pv.innerHTML = `<audio src="${url}" controls></audio>`;
  else pv.innerHTML = `<iframe src="${url}" style="width:100%;height:60vh;border:0"></iframe>`;
  w.querySelector('.dl').onclick = () => downloadBlob(name, blob);
  w.querySelector('.x').onclick = () => { URL.revokeObjectURL(url); w.remove(); };
}

function openEditor(sess, path, name, text) {
  const w = modal(`
    <h3>${esc(name)}</h3>
    <textarea class="ed" spellcheck="false"></textarea>
    <div class="row"><button class="sv">Сохранить</button><button class="dl">Скачать</button><button class="x">Закрыть</button></div>`);
  w.querySelector('.ed').value = text;
  w.querySelector('.sv').onclick = async () => {
    try {
      const bytes = new TextEncoder().encode(w.querySelector('.ed').value);
      await writeRemote(sess, path, bytes);
      log('Сохранено: ' + path);
      w.remove();
    } catch (e) { log('Сохранить ' + path + ': ' + e.message, 'err'); }
  };
  w.querySelector('.dl').onclick = () => downloadBlob(name, new Blob([w.querySelector('.ed').value]));
  w.querySelector('.x').onclick = () => w.remove();
}

async function uploadFiles(sess, p, files) {
  for (const f of files) {
    const path = (p.cwd === '/' || p.cwd == null ? '/' : p.cwd) + '/' + f.name;
    try {
      foot(p, 'Загрузка ' + f.name + '…');
      await writeRemote(sess, path, new Uint8Array(await f.arrayBuffer()), footProg(p, f.name));
      foot(p, 'Загружен: ' + f.name);
      log('Загружен на ' + sess.nick + ': ' + path);
    } catch (e) { foot(p, 'Ошибка: ' + e.message); }
  }
  if (p.cwd) navigate(p, p.cwd);
}

function modal(html) {
  const back = document.createElement('div');
  back.className = 'modal-back';
  back.innerHTML = `<div class="modal wide">${html}</div>`;
  el('modal-root').appendChild(back);
  return back;
}
