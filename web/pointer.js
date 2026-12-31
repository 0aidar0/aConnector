// Оверлей указки: лазерная точка с затухающим шлейфом (mode 'dot')
// или прожектор — затемнение всего, кроме круга (mode 'spot').
// События: Tauri 'pres-pointer' или postMessage {t:'pp'|'pres-pointer',...}
// {x,y 0..1, on, mode}. Автоскрытие через 2 с без обновлений.

const cv = document.getElementById('cv');
const ctx = cv.getContext('2d');
let W = 0, H = 0;
function resize() { W = cv.width = innerWidth; H = cv.height = innerHeight; }
resize();
addEventListener('resize', resize);

let cur = null;          // {x,y,mode,at}
const trail = [];        // [{x,y,at}]
let hideT = null;
let raf = 0, running = false;

function show(d) {
  if (!d || d.on === false) { cur = null; draw(); scheduleHide(); return; }
  cur = { x: Math.min(1, Math.max(0, +d.x || 0)), y: Math.min(1, Math.max(0, +d.y || 0)),
          mode: d.mode === 'spot' ? 'spot' : 'dot', at: performance.now() };
  trail.push({ x: cur.x, y: cur.y, at: cur.at });
  if (trail.length > 24) trail.shift();
  draw();
  scheduleHide();
}

function scheduleHide() {
  if (hideT) clearTimeout(hideT);
  hideT = setTimeout(() => { cur = null; trail.length = 0; draw(); }, 2000);
}

function draw() {
  ctx.clearRect(0, 0, W, H);
  if (cur && cur.mode === 'spot') {
    const cx = cur.x * W, cy = cur.y * H, r = Math.min(W, H) * 0.16;
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.fillRect(0, 0, W, H);
    ctx.save();
    ctx.globalCompositeOperation = 'destination-out';
    const g = ctx.createRadialGradient(cx, cy, r * 0.7, cx, cy, r);
    g.addColorStop(0, 'rgba(0,0,0,1)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, 7); ctx.fill();
    ctx.restore();
  }
  if (cur && cur.mode === 'dot') {
    const now = performance.now();
    // шлейф
    for (const p of trail) {
      const age = now - p.at;
      if (age > 350) continue;
      const a = (1 - age / 350) * 0.6;
      const rr = 6 + age / 60;
      ctx.fillStyle = `rgba(255,40,20,${a})`;
      ctx.beginPath(); ctx.arc(p.x * W, p.y * H, rr, 0, 7); ctx.fill();
    }
    // свечение + точка
    const cx = cur.x * W, cy = cur.y * H;
    let g = ctx.createRadialGradient(cx, cy, 0, cx, cy, 26);
    g.addColorStop(0, 'rgba(255,60,30,0.9)');
    g.addColorStop(1, 'rgba(255,60,30,0)');
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(cx, cy, 26, 0, 7); ctx.fill();
    ctx.fillStyle = '#ff2a14';
    ctx.beginPath(); ctx.arc(cx, cy, 7, 0, 7); ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }
}

// анимация затухания шлейфа
function tick() { draw(); if (cur) raf = requestAnimationFrame(tick); else running = false; }
const origShow = show;
show = d => { origShow(d); if (!running) { running = true; raf = requestAnimationFrame(tick); } };

// ---------- вход ----------
function onMsg(m) {
  if (!m) return;
  if (m.t === 'pp' || m.t === 'pres-pointer' || (m.x !== undefined)) show(m);
}
addEventListener('message', e => onMsg(e.data));

// Tauri-событие pres-pointer
if (window.__TAURI__ && window.__TAURI__.event && window.__TAURI__.event.listen) {
  window.__TAURI__.event.listen('pres-pointer', e => onMsg(e.payload)).catch(() => {});
}

// тестовый крючок
window.__pointer = { show: onMsg };
