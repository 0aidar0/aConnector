// Идентичность друга: 9-значный ID + пара ключей ECDSA P-256 (приватный неэкспортируемый, IndexedDB).
import { bus, state, log, b64u8, u8b64, idb, idbGet, idbPut } from './common.js';

const IDB = idb('aconn-identity', 'kv');
let keyPair = null;

export function fmtId(digits) { return digits.slice(0, 3) + ' ' + digits.slice(3, 6) + ' ' + digits.slice(6); }

export async function ensureId() {
  let id = localStorage.getItem('aconn-id');
  if (!id || !/^\d{9}$/.test(id)) {
    const a = crypto.getRandomValues(new Uint8Array(9));
    id = [...a].map(x => '0123456789'[x % 10]).join('');
    if (id[0] === '0') id = '1' + id.slice(1);
    localStorage.setItem('aconn-id', id);
  }
  state.myId = id;
  return id;
}

export async function ensureKeys() {
  if (keyPair) return keyPair;
  try { keyPair = await idbGet(IDB, 'kv', 'ec'); } catch {}
  if (!keyPair) {
    keyPair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
    await idbPut(IDB, 'kv', keyPair, 'ec');
  }
  return keyPair;
}

export async function myPubKey() {
  const kp = await ensureKeys();
  const pub = b64u8(new Uint8Array(await crypto.subtle.exportKey('spki', kp.publicKey)));
  state.myPub = pub;
  return pub;
}

export async function signChallenge(nonceB64) {
  const kp = await ensureKeys();
  return b64u8(new Uint8Array(await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, u8b64(nonceB64))));
}

export async function verifyChallenge(pubB64, nonceB64, sigB64) {
  try {
    const key = await crypto.subtle.importKey('spki', u8b64(pubB64),
      { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' },
      key, u8b64(sigB64), u8b64(nonceB64));
  } catch { return false; }
}

// ---------- список друзей ----------
export function friends() {
  try { return JSON.parse(localStorage.getItem('aconn-friends') || '[]'); }
  catch { return []; }
}
function saveFriends(list) { localStorage.setItem('aconn-friends', JSON.stringify(list)); }
export function getFriend(id) { return friends().find(f => f.id === id) || null; }
export function addFriend(f) { // {id, nick, pub}
  const list = friends().filter(x => x.id !== f.id);
  list.push(f);
  saveFriends(list);
  bus.emit('friends-changed');
}
export function removeFriend(id) {
  saveFriends(friends().filter(x => x.id !== id));
  bus.emit('friends-changed');
}
