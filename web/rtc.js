// Сессия WebRTC: каналы ctrl/data/input/inputr/signal, perfect negotiation, статистика,
// турбо-полосы (доп. RTCPeerConnection через signal-канал), кадры со смещением.
import { bus, state, log, fmtSize } from './common.js';

let sessionIdc = 0;

function iceServers() {
  const s = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  const url = localStorage.getItem('turn-url');
  if (url) {
    s.push({ urls: url, username: localStorage.getItem('turn-user') || '',
      credential: localStorage.getItem('turn-pass') || '' });
  }
  return s;
}

const MAX_MSG = 256 * 1024;      // потолок кадра
const HIGH_WATER = 8 * 1024 * 1024;
const LOW_WATER = 2 * 1024 * 1024;

export class Session {
  constructor(polite) {
    this.id = ++sessionIdc;
    this.polite = polite;
    this.makingOffer = false;
    this.ignoreOffer = false;
    this.signalReady = false;
    this.ch = {};
    this.nick = 'Собеседник';
    this.caps = {};
    this.connected = false;
    this.ping = null;
    this.path = '—';
    this.speed = 0;
    this.peerKey = null;         // id друга / peer id (для чата/истории)
    this.verified = false;
    this._lastSeen = Date.now();
    this._lastBytes = 0;
    this._lastStatsT = 0;
    this._hb = null;
    this._st = null;
    this._reqId = 0;
    this._pending = new Map();
    this.onctrl = null;
    this.frameHandlers = [];      // (sess, frame{tid,off,flags,payload})
    this.closed = false;
    // полосы
    this.lanes = [];              // [{pc,dc,drain:[]}]
    this._laneRR = 0;
    this._lanePending = {};       // i -> lane pc в процессе
    this.laneCount = 1;
    this._mkPc();
  }

  _mkPc() {
    const pc = this.pc = new RTCPeerConnection({ iceServers: iceServers() });

    pc.onnegotiationneeded = async () => {
      if (!this.signalReady || pc.signalingState !== 'stable') return;
      try {
        this.makingOffer = true;
        await pc.setLocalDescription();
        this.ch.signal.send(JSON.stringify({ description: pc.localDescription }));
      } catch (e) { console.error(e); }
      finally { this.makingOffer = false; }
    };
    pc.onicecandidate = e => {
      if (this.signalReady && e.candidate)
        this.ch.signal.send(JSON.stringify({ candidate: e.candidate }));
    };
    pc.ondatachannel = e => this._setupCh(e.channel);
    pc.ontrack = e => bus.emit('remote-track', this, e);
    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      if (s === 'connected') this._onConnected();
      if (s === 'failed' || s === 'closed') this.close('webrtc ' + s);
    };
  }

  // размер кадра по договорённому SCTP (минус запас под заголовок)
  chunkSize() {
    const m = (this.pc.sctp && this.pc.sctp.maxMessageSize) || 64 * 1024;
    return Math.max(16 * 1024, Math.min(MAX_MSG, m) - 1024);
  }

  _setupCh(c) {
    this.ch[c.label] = c;
    switch (c.label) {
      case 'signal':
        c.onopen = () => { this.signalReady = true; };
        c.onclose = () => { this.signalReady = false; };
        c.onmessage = e => this._onSignal(JSON.parse(e.data));
        break;
      case 'ctrl':
        c.onopen = () => this.ctrl({ t: 'hello', nick: state.nick, caps: state.caps, myId: state.myId, pub: state.myPub });
        c.onmessage = e => this._onCtrl(JSON.parse(e.data));
        break;
      case 'data':
        c.binaryType = 'arraybuffer';
        this._setupLaneChannel({ dc: c, drain: [] }, c);
        break;
      case 'input':
      case 'inputr':
        c.onmessage = e => bus.emit('remote-input', this, JSON.parse(e.data));
        break;
    }
  }

  _setupLaneChannel(lane, c) {
    c.binaryType = 'arraybuffer';
    c.bufferedAmountLowThreshold = LOW_WATER;
    c.onbufferedamountlow = () => {
      const w = lane.drain.splice(0);
      w.forEach(x => x.res());
    };
    c.onmessage = e => { lane.rxBytes = (lane.rxBytes || 0) + (e.data.byteLength || 0); this._onData(e.data); };
    c.onclose = () => {
      const w = lane.drain.splice(0);
      w.forEach(x => x.rej(new Error('channel closed')));
    };
    lane.dc = c;
  }

  createChannels() {
    this._setupCh(this.pc.createDataChannel('ctrl', { ordered: true }));
    const lane0 = { pc: this.pc, drain: [] };
    this._setupLaneChannel(lane0, this.pc.createDataChannel('data', { ordered: true }));
    this.lanes = [lane0];
    this._setupCh(this.pc.createDataChannel('signal', { ordered: true }));
    this._setupCh(this.pc.createDataChannel('input', { ordered: false, maxRetransmits: 0 }));
    this._setupCh(this.pc.createDataChannel('inputr', { ordered: true }));
  }

  async _waitIce() {
    if (this.pc.iceGatheringState === 'complete') return;
    const pc = this.pc;
    await new Promise(res => {
      const to = setTimeout(res, 5000);
      pc.addEventListener('icegatheringstatechange', function f() {
        if (pc.iceGatheringState === 'complete') {
          clearTimeout(to); pc.removeEventListener('icegatheringstatechange', f); res();
        }
      });
    });
  }

  async makeOffer() {
    this.createChannels();
    await this.pc.setLocalDescription(await this.pc.createOffer());
    await this._waitIce();
    return this.pc.localDescription.sdp;
  }

  async makeAnswer(offerSdp) {
    const lane0 = { pc: this.pc, drain: [] };
    this.lanes = [lane0];
    // канал 'data' придёт через ondatachannel — надо привязать к lane0
    const orig = this.pc.ondatachannel;
    this.pc.ondatachannel = e => {
      if (e.channel.label === 'data') this._setupLaneChannel(lane0, e.channel);
      else this._setupCh(e.channel);
    };
    await this.pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
    await this.pc.setLocalDescription(await this.pc.createAnswer());
    await this._waitIce();
    return this.pc.localDescription.sdp;
  }

  async acceptAnswer(answerSdp) {
    // идемпотентно: повторный ответ (гонка каналов) не применяем
    if (this.pc.signalingState === 'stable') return;
    await this.pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
  }

  async _onSignal(m) {
    try {
      if (m.lane !== undefined) return this._onLaneSignal(m);
      if (m.description) {
        const d = m.description;
        // ответ валиден только при ожидающем локальном оффере; «устаревший» ответ — игнор
        if (d.type === 'answer' && this.pc.signalingState === 'stable') return;
        const collision = d.type === 'offer' && (this.makingOffer || this.pc.signalingState !== 'stable');
        this.ignoreOffer = !this.polite && collision;
        if (this.ignoreOffer) return;
        await this.pc.setRemoteDescription(d);
        if (d.type === 'offer') {
          await this.pc.setLocalDescription();
          this.ch.signal.send(JSON.stringify({ description: this.pc.localDescription }));
        }
      } else if (m.candidate) {
        try { await this.pc.addIceCandidate(m.candidate); }
        catch (e) { if (!this.ignoreOffer) throw e; }
      }
    } catch (e) { console.error('signal', e); }
  }

  // ---------- турбо-полосы ----------
  // Инициатор (impolite/admin или любая сторона, у кого lanes запрошены) создаёт n-1 доп. PC.
  async setupLanes(n) {
    n = Math.min(8, Math.max(1, n | 0));
    const want = n - this.lanes.length;
    if (want <= 0) return;
    for (let i = 0; i < want; i++) this._mkLane(this.lanes.length + i);
  }

  _mkLane(i) {
    const pc = new RTCPeerConnection({ iceServers: iceServers() });
    const lane = { pc, drain: [] };
    this._lanePending[i] = lane;   // ответы/кандидаты должны попадать в ЭТОТ pc
    pc.onicecandidate = e => {
      if (e.candidate && this.signalReady)
        this.ch.signal.send(JSON.stringify({ lane: i, candidate: e.candidate }));
    };
    pc.ondatachannel = e => { if (e.channel.label === 'lane') { this._setupLaneChannel(lane, e.channel); this._laneReady(i, lane); } };
    const dc = pc.createDataChannel('lane', { ordered: true });
    this._setupLaneChannel(lane, dc);
    this._laneReady(i, lane);
    (async () => {
      // ждём открытия signal-канала
      if (!this.signalReady) await new Promise(res => {
        const t = setTimeout(res, 8000);
        const c = this.ch.signal;
        const h = () => { if (this.signalReady) { clearTimeout(t); c.removeEventListener('open', h); res(); } };
        c.addEventListener('open', h); h();
      }).catch(() => {});
      await pc.setLocalDescription(await pc.createOffer());
      if (this.signalReady)
        this.ch.signal.send(JSON.stringify({ lane: i, description: pc.localDescription }));
    })().catch(e => console.error('lane offer', e));
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        lane.dead = true;
        const w = lane.drain.splice(0); w.forEach(x => x.rej(new Error('lane closed')));
      }
    };
  }

  _laneReady(i, lane) {
    if (!this.lanes.includes(lane)) this.lanes.push(lane);
    this.laneCount = this.lanes.filter(l => !l.dead && l.dc && l.dc.readyState === 'open').length || 1;
    bus.emit('lanes', this);
  }

  async _onLaneSignal(m) {
    let lane = this._lanePending[m.lane];
    if (!lane) {
      const pc = new RTCPeerConnection({ iceServers: iceServers() });
      lane = this._lanePending[m.lane] = { pc, drain: [] };
      pc.onicecandidate = e => {
        if (e.candidate && this.signalReady)
          this.ch.signal.send(JSON.stringify({ lane: m.lane, candidate: e.candidate }));
      };
      pc.ondatachannel = e => { if (e.channel.label === 'lane') { this._setupLaneChannel(lane, e.channel); this._laneReady(m.lane, lane); } };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          lane.dead = true;
          const w = lane.drain.splice(0); w.forEach(x => x.rej(new Error('lane closed')));
        }
      };
    }
    if (m.description) {
      if (m.description.type === 'answer' && lane.pc.signalingState === 'stable') return;
      await lane.pc.setRemoteDescription(m.description);
      if (m.description.type === 'offer') {
        await lane.pc.setLocalDescription();
        if (this.signalReady)
          this.ch.signal.send(JSON.stringify({ lane: m.lane, description: lane.pc.localDescription }));
      }
    } else if (m.candidate) {
      try { await lane.pc.addIceCandidate(m.candidate); } catch {}
    }
  }

  openLanes() {
    return this.lanes.filter(l => !l.dead && l.dc && l.dc.readyState === 'open');
  }

  laneStats() {
    return this.lanes.map((l, i) => ({
      i, open: !l.dead && l.dc && l.dc.readyState === 'open',
      tx: l.txBytes || 0, rx: l.rxBytes || 0,
    }));
  }

  waitLaneDrain(lane, highWater) {
    const dc = lane.dc;
    if (!dc || dc.readyState !== 'open') return Promise.reject(new Error('lane closed'));
    if (dc.bufferedAmount <= (highWater || HIGH_WATER)) return Promise.resolve();
    return new Promise((res, rej) => lane.drain.push({ res, rej }));
  }

  // Совместимость: старый waitDrain ждёт основной канал.
  waitDrain(highWater) { return this.waitLaneDrain(this.lanes[0], highWater); }

  // ---------- отправка ----------
  ctrl(obj) {
    if (this.ch.ctrl && this.ch.ctrl.readyState === 'open') this.ch.ctrl.send(JSON.stringify(obj));
  }
  inputSend(obj, reliable) {
    const c = reliable ? this.ch.inputr : this.ch.input;
    if (c && c.readyState === 'open') c.send(JSON.stringify(obj));
  }

  request(obj, timeoutMs) {
    const req = ++this._reqId;
    return new Promise((res, rej) => {
      this._pending.set(req, { res, rej });
      this.ctrl(Object.assign({ req }, obj));
      setTimeout(() => { if (this._pending.delete(req)) rej(new Error('timeout')); }, timeoutMs || 30000);
    });
  }
  respond(req, result) { this.ctrl({ res: req, ok: true, result }); }
  respondErr(req, error) { this.ctrl({ res: req, ok: false, error: String(error && error.message || error) }); }

  // Кадр данных: [u32 tid][u8 flags][u32 offHi][u32 offLo][payload]. flags: bit0=last, bit1=deflate.
  // Распределяем по полосам round-robin; возвращает промис записи в канал.
  sendDataFrame(tid, off, payload, flags, lane) {
    const n = 13 + (payload ? payload.byteLength : 0);
    const buf = new Uint8Array(n);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, tid);
    dv.setUint8(4, flags || 0);
    dv.setUint32(5, Math.floor(off / 0x100000000));
    dv.setUint32(9, off >>> 0);
    if (payload) buf.set(new Uint8Array(payload), 13);
    const lanes = this.openLanes();
    const l = lane || lanes[this._laneRR++ % lanes.length];
    if (!l) return Promise.reject(new Error('no open lanes'));
    l.dc.send(buf.buffer);
    l.txBytes = (l.txBytes || 0) + buf.byteLength;
    return this.waitLaneDrain(l);
  }

  _onCtrl(m) {
    this._lastSeen = Date.now();
    if (m.t === 'ping') { this.ctrl({ t: 'pong', ts: m.ts }); return; }
    if (m.t === 'pong') { this.ping = Date.now() - m.ts; bus.emit('session-ping', this); return; }
    if (m.res !== undefined) {
      const p = this._pending.get(m.res);
      if (p) { this._pending.delete(m.res); m.ok ? p.res(m.result) : p.rej(new Error(m.error)); }
      return;
    }
    if (this.onctrl) this.onctrl(m);
    bus.emit('ctrl', this, m);
  }

  _onData(data) {
    if (!(data instanceof ArrayBuffer) || data.byteLength < 13) return;
    const dv = new DataView(data);
    const flags = dv.getUint8(4);
    const fr = {
      tid: dv.getUint32(0),
      flags,
      last: (flags & 1) !== 0,
      compressed: (flags & 2) !== 0,
      off: dv.getUint32(5) * 0x100000000 + dv.getUint32(9),
      payload: new Uint8Array(data, 13)
    };
    this._lastSeen = Date.now();
    for (const h of this.frameHandlers) { try { h(this, fr); } catch (e) { console.error(e); } }
    bus.emit('frame', this, fr);
  }

  _onConnected() {
    if (this.connected) return;
    this.connected = true;
    this._lastSeen = Date.now();
    log('Соединение с ' + this.nick + ' установлено.');
    bus.emit('session-connected', this);
    this._hb = setInterval(() => {
      this.ctrl({ t: 'ping', ts: Date.now() });
      if (Date.now() - this._lastSeen > 15000) this.close('timeout');
    }, 3000);
    this._st = setInterval(() => this._stats(), 2000);
    // турбо-полосы — создаёт только инициатор (impolite = offerer), 1 = без доп. полос
    if (!this.polite && state.settings.lanes > 1) {
      this.setupLanes(state.settings.lanes).catch(e => console.error('lanes', e));
    }
  }

  async _stats() {
    if (!this.pc) return;
    try {
      const stats = await this.pc.getStats();
      let pair = null, cands = {};
      stats.forEach(r => {
        if (r.type === 'candidate-pair' && r.state === 'succeeded' && (r.nominated || r.selected)) pair = r;
        if (r.type === 'local-candidate' || r.type === 'remote-candidate') cands[r.id] = r;
      });
      if (!pair) stats.forEach(r => {
        if (r.type === 'transport' && r.selectedCandidatePairId)
          stats.forEach(r2 => { if (r2.id === r.selectedCandidatePairId) pair = r2; });
      });
      if (pair) {
        const loc = cands[pair.localCandidateId] || {};
        const rem = cands[pair.remoteCandidateId] || {};
        const names = { host: 'лок.', srflx: 'прямой', prflx: 'прямой', relay: 'TURN' };
        this.path = (names[loc.candidateType] || loc.candidateType || '?') + '↔' +
                    (names[rem.candidateType] || rem.candidateType || '?');
        const bytes = (pair.bytesSent || 0) + (pair.bytesReceived || 0);
        const now = Date.now();
        if (this._lastStatsT) { this.speed = (bytes - this._lastBytes) / ((now - this._lastStatsT) / 1000); this.speedAt = now; }
        this._lastBytes = bytes; this._lastStatsT = now;
        bus.emit('session-stats', this);
      }
    } catch {}
  }

  close(reason) {
    if (this.closed) return;
    this.closed = true;
    this.connected = false;
    clearInterval(this._hb); clearInterval(this._st);
    try { Object.values(this.ch).forEach(c => c.close()); } catch {}
    try { this.lanes.forEach(l => { try { l.dc && l.dc.close(); } catch {} try { l.pc !== this.pc && l.pc.close(); } catch {} }); } catch {}
    try { this.pc.close(); } catch {}
    bus.emit('session-closed', this, reason);
  }
}
