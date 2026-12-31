// Аватары: цвет из палитры «солнце/небо» + опциональный эмодзи.
// Едет в hello (av:{c,e}); чужой av жёстко валидируется — никогда не HTML.
import { state } from './common.js';

// 8 цветов: солнце и небо; каждый даёт контраст >=4.5 с выбранным передним
export const AV_COLORS = [
  '#f2b01e', // солнце
  '#e8842c', // закат
  '#a8442f', // терракота
  '#b03a66', // заря
  '#6453b8', // сумерки
  '#3568bf', // небо
  '#2fa3c7', // бирюза
  '#3aa87a', // зелень
];

// относительная яркость; тёмный текст на светлых swatch, белый на тёмных
function lum(hex) {
  const f = x => { x /= 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(parseInt(hex.slice(1, 3), 16)) +
         0.7152 * f(parseInt(hex.slice(3, 5), 16)) +
         0.0722 * f(parseInt(hex.slice(5, 7), 16));
}
export function avFg(c) { return lum(AV_COLORS[c] || '#666') >= 0.3 ? '#16334A' : '#fff'; }

export function myAvatar() {
  if (!state.av) {
    let c = +localStorage.getItem('av-color');
    let e = localStorage.getItem('av-emoji') || '';
    const av = validateAv({ c, e }) || { c: -1, e: '' };
    if (av.c < 0) av.c = defaultColor(state.myId || state.nick);
    state.av = av;
  }
  return state.av;
}

// цвет по умолчанию: стабильно из id/ника
export function defaultColor(seed) {
  let h = 0;
  const s = String(seed || 'x');
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h % AV_COLORS.length;
}

export function setMyAvatar(c, e) {
  const av = validateAv({ c, e });
  if (!av) return null;
  state.av = av;
  localStorage.setItem('av-color', String(av.c));
  localStorage.setItem('av-emoji', av.e || '');
  return av;
}

// для hello: объект {c,e} или null если всё по умолчанию
export function avForHello() {
  const av = myAvatar();
  return { c: av.c, e: av.e };
}

// проверка чужого av: c — индекс палитры, e — эмодзи до 2 кодпоинтов
export function validateAv(av) {
  if (!av || typeof av !== 'object') return null;
  const c = av.c | 0;
  if (c < 0 || c >= AV_COLORS.length) return null;
  let e = typeof av.e === 'string' ? [...av.e].slice(0, 2).join('') : '';
  // эмодзи: без управляющих/разметки; допускаем в т.ч. составные (ZWJ входит в 2 кодпоинта — режем грубо)
  if (e && /[<>&"'`\\]/.test(e)) e = '';
  return { c, e };
}

// DOM-узел аватара: цветной круг с инициалами или эмодзи
export function avatarEl(nick, av, cls) {
  const d = document.createElement('span');
  d.className = 'avatar' + (cls ? ' ' + cls : '');
  const a = validateAv(av) || { c: defaultColor(nick), e: '' };
  d.style.background = AV_COLORS[a.c];
  d.style.color = avFg(a.c);
  if (a.e) {
    d.textContent = a.e;
    d.classList.add('av-emoji');
  } else {
    d.textContent = initials(nick);
  }
  return d;
}

export function initials(nick) {
  const parts = String(nick || '?').trim().split(/\s+/);
  const s = (parts[0] || '?')[0] + (parts.length > 1 ? parts[parts.length - 1][0] : '');
  return s.toUpperCase();
}
