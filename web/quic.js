// QUIC-транспорт между нативными узлами (программа/помощник): handshake по
// ctrl-каналу WebRTC ({t:'quic-hello'}), результат — sess.transport='quic'.
// Авторизация доступа к файлам — quic.authorize от стороны, давшей доступ.
import { bus, state, log } from './common.js';
import { nativeAvailable, callNative } from './native.js';

export function quicKey(sess) {
  return sess.peerKey != null ? String(sess.peerKey) : 's' + sess.id;
}
export function quicReady(sess) {
  return sess.transport === 'quic' && !!sess._quicKey && nativeAvailable();
}

export function authorizeSess(sess, on) {
  if (!sess._quicKey || !nativeAvailable()) return;
  callNative('quic.authorize', { peerKey: sess._quicKey, fs: !!on }).catch(() => {});
}
export function authorizeAll(on) {
  for (const s of state.sessions.values()) authorizeSess(s, on);
}

export function closeQuic(sess) {
  if (sess._quicKey && nativeAvailable())
    callNative('quic.close', { peerKey: sess._quicKey }).catch(() => {});
}

// общий in-flight prepare: quic-hello может прийти дважды (инициация + ответ),
// connect не должен обогнать prepare в нативном ядре
function ensurePrep(sess) {
  if (!sess._prepP) {
    const key = quicKey(sess);
    sess._quicKey = key;
    sess._quicState = 'preparing';
    sess._prepP = callNative('quic.prepare', { peerKey: key })
      .then(prep => sess.ctrl({ t: 'quic-hello', candidates: prep.candidates, fp: prep.fp }))
      .catch(e => { sess._prepP = null; sess._quicState = null; sess._quicKey = null; throw e; });
  }
  return sess._prepP;
}

// инициируем, когда увидели у пира caps.quic
export async function tryQuic(sess) {
  if (!nativeAvailable() || !sess.connected) return;
  try { await ensurePrep(sess); } catch {}
}

// входящий quic-hello: готовим свой ответ при необходимости и подключаемся
export async function onQuicHello(sess, m) {
  if (!nativeAvailable()) return;
  try {
    await ensurePrep(sess);
    if (sess._quicState === 'connecting' || sess.transport === 'quic') return;
    sess._quicState = 'connecting';
    const key = quicKey(sess);
    const role = String(state.myId || '') < String(sess.peerKey || '') ? 'client' : 'server';
    await callNative('quic.connect', {
      peerKey: key, remote: m.candidates, remoteFp: m.fp, role,
    });
    sess.transport = 'quic';
    sess._quicState = 'up';
    log('QUIC-канал с ' + sess.nick + ' установлен.');
    bus.emit('transport', sess);
  } catch (e) {
    sess.transport = 'webrtc';
    sess._quicState = 'failed';
    log('QUIC с ' + sess.nick + ' не поднялся (' + (e && e.message) + ') — остаёмся на WebRTC.', 'warn');
    bus.emit('transport', sess);
  }
}
