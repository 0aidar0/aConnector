// Меню профиля: кнопка-аватар в шапке + выдвижная панель (справа на ПК,
// снизу на телефоне). Разделы: профиль, связь, быстрые настройки, действия.
import { bus, state, log, el, esc, toast, releasesUrl } from './common.js';
import { isTauri, nativeAvailable, nativeKind, callNative } from './native.js';
import { AV_COLORS, myAvatar, setMyAvatar, avatarEl, avForHello, validateAv } from './avatar.js';
import { ensureId, myPubKey, fmtId } from './identity.js';
import { backendKind } from './signal.js';
import { workerUrl, turnConfigured } from './ice.js';
import { u8b64 } from './common.js';

export function initProfile() {
  for (const id of ['btn-h-settings', 'btn-f-settings']) {
    const b = el(id);
    if (!b) continue;
    b.classList.add('avatar-btn');
    b.onclick = openDrawer;
  }
  bus.on('session-connected', refreshAvatarBtns);
  bus.on('signal-state', () => renderConn());
}

// кнопка-аватар в шапке: круг с моим аватаром
export function refreshAvatarBtns() {
  for (const id of ['btn-h-settings', 'btn-f-settings']) {
    const b = el(id);
    if (!b) continue;
    b.innerHTML = '';
    b.appendChild(avatarEl(state.nick, myAvatar(), 'sm'));
  }
}

export async function fingerprint() {
  const pub = await myPubKey(); // base64 spki
  const bytes = u8b64(pub);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hex = [...digest.slice(0, 16)].map(b => b.toString(16).padStart(2, '0')).join('');
  return hex.replace(/(.{8})(?=.)/g, '$1 '); // 4 группы по 8
}

// ---------- drawer ----------
export function openDrawer() {
  if (el('profile-drawer')) { renderDrawer(); return; }
  const back = document.createElement('div');
  back.id = 'profile-back';
  back.className = 'drawer-back';
  back.innerHTML = `<div id="profile-drawer" class="drawer" role="dialog" aria-modal="true" aria-label="Профиль"></div>`;
  document.body.appendChild(back);
  renderDrawer();

  const drawer = back.firstElementChild;
  back.onclick = e => { if (e.target === back) closeDrawer(); };
  const keyH = e => { if (e.key === 'Escape') { closeDrawer(); } else if (e.key === 'Tab') trapTab(e, drawer); };
  back._keyH = keyH;
  document.addEventListener('keydown', keyH, true);
  // свайп вниз на телефоне
  let ty = null;
  drawer.addEventListener('touchstart', e => { ty = e.touches[0].clientY; }, { passive: true });
  drawer.addEventListener('touchmove', e => {
    if (ty == null) return;
    const dy = e.touches[0].clientY - ty;
    if (dy > 90 && drawer.scrollTop <= 0) closeDrawer();
  }, { passive: true });
  const first = drawer.querySelector('button,input');
  if (first) first.focus();
}

export function closeDrawer() {
  const back = el('profile-back');
  if (!back) return;
  document.removeEventListener('keydown', back._keyH, true);
  back.remove();
}

function trapTab(e, drawer) {
  const items = [...drawer.querySelectorAll('button,input,select,a[href]')]
    .filter(n => !n.disabled && n.offsetParent);
  if (!items.length) return;
  const f = items.indexOf(document.activeElement);
  if (e.shiftKey && (f <= 0)) { items[items.length - 1].focus(); e.preventDefault(); }
  else if (!e.shiftKey && f === items.length - 1) { items[0].focus(); e.preventDefault(); }
}

async function renderDrawer() {
  const d = el('profile-drawer');
  if (!d) return;
  const av = myAvatar();
  const id = state.myId || (await ensureId());
  const fp = await fingerprint();
  d.innerHTML = `
    <div class="drawer-head">
      <span id="pf-av"></span>
      <div>
        <input id="pf-nick" maxlength="24" autocomplete="off" value="${esc(state.nick === 'Я' ? '' : state.nick)}" placeholder="Ваш ник">
        <div class="hint">ID: <b id="pf-id">${esc(fmtId(id))}</b>
          <button id="pf-copy" class="mini">Копировать</button></div>
      </div>
      <span class="spacer"></span>
      <button id="pf-close" class="icon-btn" title="Закрыть">✕</button>
    </div>
    <div class="pf-palette" id="pf-palette"></div>
    <div class="row"><input id="pf-emoji" maxlength="4" placeholder="эмодзи (опц.)" value="${esc(av.e || '')}"></div>
    <div class="hint">Отпечаток: <code id="pf-fp">${esc(fp)}</code>
      <div class="hint">сверьте с другом по телефону</div></div>
    <h4>Связь</h4>
    <div id="pf-conn"></div>
    <h4>Быстрые настройки</h4>
    <div id="pf-quick"></div>
    <div class="pf-actions">
      <button id="pf-settings">Все настройки</button>
      <button id="pf-log">Журнал</button>
      <button id="pf-about">О программе</button>
      <button id="pf-tray" class="hidden">Свернуть в трей</button>
      <button id="pf-leave" class="pf-phone-only">Выйти</button>
    </div>`;

  // аватар + палитра
  d.querySelector('#pf-av').appendChild(avatarEl(state.nick, av, 'lg'));
  const pal = d.querySelector('#pf-palette');
  AV_COLORS.forEach((c, i) => {
    const b = document.createElement('button');
    b.className = 'pf-color' + (av.c === i ? ' on' : '');
    b.style.background = c;
    b.title = c;
    b.onclick = () => {
      setMyAvatar(i, d.querySelector('#pf-emoji').value.trim());
      renderDrawer(); refreshAvatarBtns(); announceAv();
    };
    pal.appendChild(b);
  });
  d.querySelector('#pf-emoji').onchange = e => {
    setMyAvatar(av.c, e.target.value.trim());
    renderDrawer(); refreshAvatarBtns(); announceAv();
  };
  d.querySelector('#pf-nick').onchange = e => {
    state.nick = e.target.value.trim() || 'Я';
    localStorage.setItem('nick', state.nick);
    const n = el('nick'); if (n) n.value = state.nick === 'Я' ? '' : state.nick;
    renderDrawer(); refreshAvatarBtns(); announceAv();
  };
  d.querySelector('#pf-copy').onclick = async () => {
    try { await navigator.clipboard.writeText(id); toast('ID скопирован'); } catch { toast('Не удалось', 'warn'); }
  };
  d.querySelector('#pf-close').onclick = closeDrawer;

  renderConn();
  renderQuick();
  renderActions();
}

// связь: сигналинг, сервер, TURN, активные сессии
function renderConn() {
  const box = el('pf-conn');
  if (!box) return;
  const sig = state.signalState || 'offline';
  const sigTxt = { online: 'в сети', connecting: 'подключение…', offline: 'офлайн' }[sig] || sig;
  const wk = (workerUrl() || '').trim();
  const server = wk ? 'Cloudflare Worker' : 'PeerJS (публичный)';
  const turn = turnConfigured();
  const turnTxt = turn.on
    ? 'настроен' + (turn.until ? ' (до ' + turn.until + ')' : '')
    : 'не настроен — при мобильном интернете соединение может не установиться';
  box.innerHTML = `
    <div class="pf-line"><span class="conn-dot${sig === 'online' ? ' on' : sig === 'connecting' ? ' warn' : ''}"></span>
      Сигналинг: ${esc(sigTxt)} · ${esc(server)}</div>
    <div class="pf-line">TURN: ${esc(turnTxt)}</div>
    <div id="pf-sessions"></div>`;
  const sl = box.querySelector('#pf-sessions');
  for (const s of state.sessions.values()) {
    if (!s.connected) continue;
    const row = document.createElement('div');
    row.className = 'pf-sess';
    row.innerHTML = `<span>${esc(s.nick)} · ${esc(s.path)} · ${s.ping == null ? '—' : s.ping + ' мс'}</span>`;
    const b = document.createElement('button');
    b.className = 'mini danger';
    b.textContent = 'Отключить';
    b.onclick = () => { s.close('user'); renderConn(); };
    row.appendChild(b);
    sl.appendChild(row);
  }
  if (!sl.children.length) sl.innerHTML = '<div class="hint">нет активных соединений</div>';
}

// быстрые настройки
function renderQuick() {
  const box = el('pf-quick');
  if (!box) return;
  box.innerHTML = '';
  const mk = (label, node) => {
    const l = document.createElement('label');
    l.className = 'pf-line';
    l.appendChild(node);
    l.appendChild(document.createTextNode(' ' + label));
    box.appendChild(l);
  };
  if (nativeAvailable() && state.platform !== 'android') {
    const c = document.createElement('input');
    c.type = 'checkbox';
    callNative('app.autostart.get').then(r => { c.checked = !!r.enabled; }).catch(() => {});
    c.onchange = () => callNative('app.autostart.set', { enabled: c.checked }).catch(() => {});
    mk('Автозапуск', c);
  }
  const p = document.createElement('input');
  p.type = 'checkbox'; p.checked = state.settings.particles;
  p.onchange = () => {
    state.settings.particles = p.checked;
    localStorage.setItem('set-particles', p.checked ? '1' : '0');
  };
  mk('Анимация частиц', p);
  const n = document.createElement('input');
  n.type = 'checkbox'; n.checked = localStorage.getItem('set-notify') !== '0';
  n.onchange = () => {
    localStorage.setItem('set-notify', n.checked ? '1' : '0');
    if (n.checked && 'Notification' in window && Notification.permission === 'default')
      Notification.requestPermission().catch(() => {});
  };
  mk('Уведомления', n);
  const lanes = document.createElement('input');
  lanes.type = 'number'; lanes.min = 1; lanes.max = 8; lanes.value = state.settings.lanes;
  lanes.style.width = '4em';
  lanes.onchange = () => {
    state.settings.lanes = Math.min(8, Math.max(1, +lanes.value || 4));
    localStorage.setItem('set-lanes', String(state.settings.lanes));
  };
  mk('Турбо-полосы', lanes);
  if (state.platform === 'android' && nativeAvailable()) {
    const row = document.createElement('div');
    const b = document.createElement('button');
    b.textContent = 'Не отключать в фоне';
    b.onclick = () => callNative('android.battery.request').catch(() => {});
    row.appendChild(b);
    callNative('android.battery.status').then(r => {
      if (r.ignoring) { b.disabled = true; b.textContent = 'Фоновая работа разрешена'; }
    }).catch(() => {});
    box.appendChild(row);
  }
}

// действия
function renderActions() {
  const q = s => el('profile-drawer') && el('profile-drawer').querySelector(s);
  if (!q('#pf-settings')) return;
  q('#pf-settings').onclick = () => { closeDrawer(); const b = el('btn-close-settings'); bus.emit('open-settings'); };
  q('#pf-log').onclick = async () => {
    try {
      const r = await callNative('app.logfile');
      if (nativeAvailable() && r.path) {
        await callNative('app.log.open', { path: r.path }).catch(async () => {
          // нет такой опы — просто показываем путь
          toast('Журнал: ' + r.path);
        });
        return;
      }
    } catch {}
    // браузер: скачать консольный журнал
    const rows = [...document.querySelectorAll('#log-f li, #log li, #log-u li, #activity-log li')]
      .map(li => li.textContent).join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([rows || 'журнал пуст']));
    a.download = 'aconn-log.txt';
    a.click();
  };
  q('#pf-about').onclick = async () => {
    let ver = '';
    try { const r = await callNative('ping'); if (r && r.version) ver = ' v' + r.version; } catch {}
    const url = releasesUrl();
    const back = document.createElement('div');
    back.className = 'modal-back';
    back.innerHTML = `<div class="modal"><h3>aConnector${esc(ver)}</h3>
      <p>P2P-связь: файлы, экран, управление, презентации.</p>
      ${url ? `<p><a href="${esc(url)}" target="_blank" rel="noopener">Релизы на GitHub</a></p>` : ''}
      <div class="row"><button class="yes">Закрыть</button></div></div>`;
    back.querySelector('.yes').onclick = () => back.remove();
    document.body.appendChild(back);
  };
  const lv = q('#pf-leave');
  if (lv) lv.onclick = () => { closeDrawer(); el('btn-leave-friends')?.click(); };
  if (isTauri && state.platform !== 'android') {
    const t = q('#pf-tray');
    if (t) {
      t.classList.remove('hidden');
      t.onclick = () => {
        try {
          const w = window.__TAURI__.window.getCurrentWindow();
          w.hide();
        } catch (e) { log('Трей: ' + e.message, 'warn'); }
        closeDrawer();
      };
    }
  }
}

// сообщить всем новый аватар (hello повторно)
function announceAv() {
  for (const s of state.sessions.values())
    if (s.connected) s.ctrl({ t: 'hello', nick: state.nick, caps: state.caps, myId: state.myId, pub: state.myPub, sid: s.sid, av: avForHello() });
}
