// Чат: текст + файловые вложения, тики доставки, индикатор печати, история в IndexedDB, уведомления.
import { bus, state, log, el, esc, fmtSize, b64u8, idb, idbPut, idbGet, idbAll } from './common.js';
import { sendStream, registerReceiver, compressible } from './files.js';
import { avatarEl } from './avatar.js';

const DB = idb('aconn-chat', 'msgs');       // {peer, mine, text?, file?, name?, size?, ts, mid}
const unread = new Map();                    // peerKey -> count
let activePeer = null;                       // sess объект открытого диалога
let typingT = null;
const peerName = sess => (sess.peerKey || sess.nick || String(sess.id));

export function initChat() {
  bus.on('ctrl', onCtrl);
  bus.on('session-closed', () => renderConvs());
  el('chat-input').oninput = () => {
    if (activePeer && activePeer.connected) throttledTyping(activePeer);
  };
  el('chat-input').onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendText(); } };
  el('chat-send').onclick = sendText;
  el('chat-file-btn').onclick = () => el('chat-file-inp').click();
  el('chat-file-inp').onchange = e => { if (e.target.files[0]) sendAttachment(e.target.files[0]); e.target.value = ''; };
  if ('Notification' in window && Notification.permission === 'default')
    Notification.requestPermission().catch(() => {});
}

function throttledTyping(sess) {
  if (sess._typedAt && Date.now() - sess._typedAt < 2000) return;
  sess._typedAt = Date.now();
  sess.ctrl({ t: 'chat-typing' });
}

function onCtrl(sess, m) {
  const peer = peerName(sess);
  switch (m.t) {
    case 'chat':
      sess.ctrl({ t: 'chat-ack', mid: m.mid });
      saveMsg({ peer, mine: false, text: m.text, ts: m.ts, mid: m.mid });
      notify(sess, m.text);
      if (isOpen(sess)) renderChat(sess); else bumpUnread(sess);
      break;
    case 'chat-ack': {
      const el1 = document.querySelector(`[data-mid="${m.mid}"] .tick`);
      if (el1) el1.textContent = '✓✓';
      // запоминаем в истории, чтобы ререндер не сбрасывал тик
      (async () => {
        try {
          const rec = await idbGet(DB, 'msgs', m.mid);
          if (rec && rec.mine) { rec.acked = true; await idbPut(DB, 'msgs', rec, m.mid); }
        } catch {}
      })();
      break;
    }
    case 'chat-typing':
      if (isOpen(sess)) {
        el('chat-typing').textContent = sess.nick + ' печатает…';
        clearTimeout(sess._typingHide);
        sess._typingHide = setTimeout(() => el('chat-typing').textContent = '', 3000);
      }
      break;
    case 'chat-file': {
      const parts = new Map(); let got = 0;
      registerReceiver(sess, m.tid, m.size, {
        write: async (off, bytes) => { parts.set(off, bytes); got += bytes.byteLength; },
        done: async () => {
          const out = new Uint8Array(got);
          for (const [o, b] of parts) out.set(b, o);
          saveMsg({ peer, mine: false, file: b64u8(out), name: m.name, size: m.size, ts: m.ts, mid: m.mid });
          notify(sess, '📎 ' + m.name);
          if (isOpen(sess)) renderChat(sess); else bumpUnread(sess);
        },
      });
      break;
    }
  }
}

function isOpen(sess) { return activePeer === sess; }

function bumpUnread(sess) {
  unread.set(sess.id, (unread.get(sess.id) || 0) + 1);
  renderConvs();
}

function notify(sess, text) {
  if (document.hasFocus() && isOpen(sess)) return;
  if (localStorage.getItem('set-notify') === '0') return;
  try {
    if (Notification.permission === 'granted')
      new Notification(sess.nick, { body: String(text).slice(0, 120), tag: 'aconn-' + sess.id });
  } catch {}
  document.title = '● aConnector';
  setTimeout(() => { if (!document.hidden) document.title = 'aConnector'; }, 4000);
}

async function saveMsg(m) {
  try { await idbPut(DB, 'msgs', m, m.mid); } catch {}
}

export function renderConvs() {
  const box = el('chat-convs');
  if (!box) return;
  box.innerHTML = '';
  for (const sess of state.sessions.values()) {
    if (!sess.connected) continue;
    const b = document.createElement('button');
    b.className = 'conv';
    const n = unread.get(sess.id) || 0;
    b.appendChild(avatarEl(sess.nick, sess.av, 'sm'));
    b.insertAdjacentHTML('beforeend', ' ' + esc(sess.nick) + (n ? ` <span class="badge">${n}</span>` : ''));
    b.onclick = () => openChatFor(sess);
    box.appendChild(b);
  }
  if (!box.children.length) box.innerHTML = '<p class="hint">Нет подключённых собеседников.</p>';
}

export async function openChatFor(sess) {
  activePeer = sess;
  unread.delete(sess.id);
  renderConvs();
  el('chat-with').textContent = sess.nick;
  el('chat-pane').classList.remove('hidden');
  bus.emit('chat-opened', sess);
  await renderChat(sess);
}

async function renderChat(sess) {
  const peer = peerName(sess);
  const list = el('chat-msgs');
  list.innerHTML = '';
  let msgs = [];
  try {
    msgs = (await idbAll(DB, 'msgs')).filter(m => m.peer === peer).slice(-200);
  } catch {}
  for (const m of msgs) list.appendChild(msgEl(m));
  list.scrollTop = list.scrollHeight;
}

function msgEl(m) {
  const div = document.createElement('div');
  div.className = 'msg ' + (m.mine ? 'mine' : 'theirs');
  div.dataset.mid = m.mid || '';
  if (!m.mine && activePeer) div.prepend(avatarEl(activePeer.nick, activePeer.av, 'sm'));
  const time = new Date(m.ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  if (m.name) {
    const a = document.createElement('a');
    const bytes = Uint8Array.from(atob(m.file), c => c.charCodeAt(0));
    a.href = URL.createObjectURL(new Blob([bytes]));
    a.download = m.name;
    a.textContent = '📎 ' + m.name + ' (' + fmtSize(m.size) + ')';
    div.appendChild(a);
  } else {
    div.appendChild(document.createTextNode(m.text));
  }
  const meta = document.createElement('div');
  meta.className = 'msg-meta';
  meta.innerHTML = esc(time) + (m.mine ? ` <span class="tick">${m.acked ? '✓✓' : '✓'}</span>` : '');
  div.appendChild(meta);
  return div;
}

let midc = 0;
function sendText() {
  const t = el('chat-input').value.trim();
  if (!t || !activePeer || !activePeer.connected) return;
  const mid = 'm' + (++midc) + '-' + Date.now();
  const m = { peer: peerName(activePeer), mine: true, text: t, ts: Date.now(), mid };
  activePeer.ctrl({ t: 'chat', mid, text: t, ts: m.ts });
  saveMsg(m);
  const list = el('chat-msgs');
  list.appendChild(msgEl(m));
  list.scrollTop = list.scrollHeight;
  el('chat-input').value = '';
}

async function sendAttachment(file) {
  if (!activePeer || !activePeer.connected) return;
  const mid = 'f' + (++midc) + '-' + Date.now();
  const tid = Math.floor(Math.random() * 0x7ffffff0) + 1;
  const bytes = new Uint8Array(await file.arrayBuffer());
  activePeer.ctrl({ t: 'chat-file', mid, tid, name: file.name, size: bytes.byteLength, ts: Date.now() });
  const m = { peer: peerName(activePeer), mine: true, name: file.name, size: bytes.byteLength, file: b64u8(bytes), ts: Date.now(), mid };
  saveMsg(m);
  const list = el('chat-msgs');
  list.appendChild(msgEl(m));
  list.scrollTop = list.scrollHeight;
  await sendStream(activePeer, tid, bytes.byteLength, (off, len) => bytes.slice(off, off + len),
    { comp: compressible(file.name) });
}
