'use strict';

const $ = (s) => document.querySelector(s);
const params = new URLSearchParams(location.search);
const AVATAR_COLORS = ['#ffc23d', '#7ad66b', '#6cc6ff', '#ff8fb1', '#c49bff', '#ff9a3c', '#5fe0c4', '#f2f08a'];
const STAGE_LABEL = { raw: 'Raw', under: 'Under', perfect: 'Perfect', over: 'Over', burnt: 'Burnt' };

const S = {
  code: null, token: null, id: null,
  state: null, es: null, lanUrl: null,
  lr: null,           // local round state
  raf: 0,
  revealTimer: 0,
  qrFor: null,
};

// ---------- utils ----------
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => Number(n).toFixed(2) + 's';
function show(name) {
  document.querySelectorAll('.screen').forEach((el) => { el.hidden = el.dataset.screen !== name; });
}
function toast(msg, ms = 2500) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t);
  if (ms) toast._t = setTimeout(() => { t.hidden = true; }, ms);
}
function hideToast() { $('#toast').hidden = true; }
function colorFor(id) {
  const idx = S.state ? S.state.players.findIndex((p) => p.id === id) : 0;
  return AVATAR_COLORS[(idx < 0 ? 0 : idx) % AVATAR_COLORS.length];
}
function avatar(p) {
  return `<span class="avatar" style="background:${colorFor(p.id)}">${esc(p.name.slice(0, 1).toUpperCase())}</span>`;
}
function qrSvg(text) {
  if (typeof qrcode !== 'function') return `<p style="text-align:center;font-weight:700">${esc(text)}</p>`;
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  return qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true });
}
async function api(path, body) {
  const r = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'Something went wrong');
  return j;
}
const act = (type, extra = {}) => api(`/api/rooms/${S.code}/action`, { token: S.token, type, ...extra });

function saveSession() {
  sessionStorage.setItem('cdc:' + S.code, JSON.stringify({ token: S.token, id: S.id }));
  history.replaceState(null, '', `/?room=${S.code}`);
}
function fatal(msg, title = 'Hmm, the grill went cold') {
  if (S.es) S.es.close();
  cancelAnimationFrame(S.raf);
  $('#fatalTitle').textContent = title;
  $('#fatalMsg').textContent = msg;
  show('error');
}

// ---------- boot ----------
function getOrderId() {
  // In production this comes from the ordering flow (Order Receipt ID / Table Session Token).
  let id = params.get('order');
  if (!id) {
    id = sessionStorage.getItem('cdc:order') || 'DEMO' + Math.floor(1000 + Math.random() * 9000);
  }
  id = id.replace(/[^\w-]/g, '').slice(0, 32) || 'DEMO';
  sessionStorage.setItem('cdc:order', id);
  return id;
}

async function boot() {
  api('/api/info').then((j) => { S.lanUrl = j.lanUrl; if (S.state?.phase === 'lobby') renderLobby(S.state); }).catch(() => {});

  const room = (params.get('room') || '').toUpperCase();
  const join = (params.get('join') || '').toUpperCase();

  if (room) {
    const saved = JSON.parse(sessionStorage.getItem('cdc:' + room) || 'null');
    if (saved) { Object.assign(S, { code: room }, saved); return connect(); }
    history.replaceState(null, '', `/?join=${room}`);
    return bootJoin(room);
  }
  if (join) return bootJoin(join);

  const orderId = getOrderId();

  // One group per order: if this order already started one, don't offer the start screen again.
  try {
    const o = await api(`/api/orders/${encodeURIComponent(orderId)}`);
    if (o.used) {
      if (o.code) {
        // The game is still running: rejoin it (host's saved session) or join as a player.
        const saved = JSON.parse(sessionStorage.getItem('cdc:' + o.code) || 'null');
        if (saved) { Object.assign(S, { code: o.code }, saved); history.replaceState(null, '', `/?room=${o.code}`); return connect(); }
        history.replaceState(null, '', `/?join=${o.code}`);
        return bootJoin(o.code);
      }
      return fatal('Each order can only start one group, and this order has already had its game. Thanks for playing!', 'This order has already played');
    }
  } catch { /* if the check fails, the server still refuses a second group */ }

  $('#orderIdLabel').textContent = '#' + orderId;
  show('order');
  loadOutlets();
  $('#hostForm').onsubmit = async (e) => {
    e.preventDefault();
    $('#hostErr').textContent = '';
    const btn = e.submitter; btn.disabled = true;
    try {
      const r = await api('/api/rooms', {
        orderId, name: $('#hostName').value, phone: $('#hostPhone').value, groupName: $('#hostGroup').value,
        outletId: $('#hostOutlet').value,
      });
      Object.assign(S, { code: r.code, token: r.token, id: r.id });
      saveSession();
      connect();
    } catch (err) { $('#hostErr').textContent = err.message; }
    btn.disabled = false;
  };
}

// Host picks the outlet. ?outlet=<id> (e.g. from a table QR) preselects it.
async function loadOutlets() {
  const sel = $('#hostOutlet');
  try {
    const { outlets } = await api('/api/outlets');
    if (!outlets.length) {
      sel.innerHTML = '<option value="" disabled selected>No outlets set up yet</option>';
      $('#hostErr').textContent = 'No outlets are set up yet. Ask staff to add one.';
      return;
    }
    const pre = params.get('outlet');
    sel.innerHTML = '<option value="" disabled selected>Choose your outlet</option>' +
      outlets.map((o) => `<option value="${o.id}">${esc(o.name)}</option>`).join('');
    if (pre && outlets.some((o) => String(o.id) === pre)) sel.value = pre;
  } catch (err) {
    sel.innerHTML = '<option value="" disabled selected>Couldn\'t load outlets</option>';
    $('#hostErr').textContent = err.message;
  }
}

async function bootJoin(code) {
  $('#joinCodeLabel').textContent = code;
  show('join');
  try {
    const info = await api(`/api/rooms/${code}`);
    if (info.groupName) $('#joinGroupLabel').textContent = info.groupName;
    if (info.phase !== 'lobby') $('#joinErr').textContent = 'This game already started. Ask the host to play again.';
  } catch (err) { $('#joinErr').textContent = err.message; }
  $('#joinForm').onsubmit = async (e) => {
    e.preventDefault();
    $('#joinErr').textContent = '';
    const btn = e.submitter; btn.disabled = true;
    try {
      const r = await api(`/api/rooms/${code}/join`, { name: $('#joinName').value, phone: $('#joinPhone').value });
      Object.assign(S, { code: r.code, token: r.token, id: r.id });
      saveSession();
      connect();
    } catch (err) { $('#joinErr').textContent = err.message; }
    btn.disabled = false;
  };
}

function connect() {
  if (S.es) S.es.close();
  const es = new EventSource(`/api/rooms/${S.code}/stream?token=${encodeURIComponent(S.token)}`);
  S.es = es;
  es.onmessage = (e) => { hideToast(); render(JSON.parse(e.data)); };
  es.onerror = () => {
    if (es.readyState === EventSource.CLOSED) {
      sessionStorage.removeItem('cdc:' + S.code);
      fatal('This game has ended or you were removed from it.');
    } else {
      toast('Reconnecting…', 0);
    }
  };
}

// ---------- render dispatcher ----------
function render(st) {
  const prev = S.state;
  S.state = st;
  st.receivedAt = performance.now();
  if (st.phase !== 'round') { cancelAnimationFrame(S.raf); S.lr = null; }
  if (st.phase !== 'reveal') clearInterval(S.revealTimer);

  switch (st.phase) {
    case 'lobby': renderLobby(st); break;
    case 'howto': renderHowto(st); break;
    case 'round': renderRound(st, prev); break;
    case 'reveal': renderReveal(st, prev); break;
    case 'podium': renderPodium(st, prev); break;
  }
}

// ---------- lobby ----------
function joinUrl(code) {
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  const base = local && S.lanUrl ? S.lanUrl : location.origin;
  return `${base}/?join=${code}`;
}
function renderLobby(st) {
  show('lobby');
  $('#lobbyCode').textContent = st.code;
  $('#lobbyGroup').textContent = st.groupName || 'Lobby';
  const url = joinUrl(st.code);
  if (S.qrFor !== url) {
    $('#qr').innerHTML = qrSvg(url);
    $('#joinLink').textContent = url.replace(/^https?:\/\//, '');
    $('#joinLink').href = url;
    S.qrFor = url;
  }
  $('#playerCount').textContent = `${st.players.length}/${st.cfg.maxPlayers}`;
  $('#lobbyPlayers').innerHTML = st.players.map((p) => `
    <li class="${p.connected ? '' : 'off'}">${avatar(p)}<span class="nm">${esc(p.name)}</span>
      ${p.id === st.hostId ? '<small>HOST</small>' : p.id === st.you ? '<small>YOU</small>' : ''}</li>`).join('');
  const isHost = st.hostId === st.you;
  const online = st.players.filter((p) => p.connected).length;
  const need = st.cfg.competitiveMinPlayers;

  // Mode picker: the host chooses, everyone else sees the choice.
  for (const b of document.querySelectorAll('#modePicker .mode')) {
    const m = b.dataset.mode;
    const locked = m === 'competitive' && st.competitiveUsed;
    b.classList.toggle('on', st.mode === m);
    b.setAttribute('aria-checked', String(st.mode === m));
    b.disabled = !isHost || locked;
    b.classList.toggle('used', locked);
  }
  $('#compDesc').textContent = st.competitiveUsed
    ? 'Already played by this group. Scores are saved.'
    : `One shot per group, ${need}+ players. Best scores have a chance to win a prize.`;

  $('#startBtn').hidden = !isHost;
  $('#lobbyWait').hidden = isHost;
  const btn = $('#startBtn');
  if (!st.mode) {
    btn.disabled = true;
    btn.textContent = 'Choose a mode to start';
  } else if (st.mode === 'competitive' && online < need) {
    btn.disabled = true;
    btn.textContent = `Competitive needs ${need}+ players`;
  } else {
    btn.disabled = false;
    const label = st.mode === 'competitive' ? 'Start competitive' : 'Start casual';
    btn.textContent = online > 1 ? `${label} (${online})` : `${label} (just me)`;
  }
  $('#lobbyWait').textContent = st.mode
    ? `Host picked ${st.mode === 'competitive' ? '🏆 Competitive' : '😎 Casual'}. Waiting for them to start…`
    : 'Waiting for the host to pick a mode…';
}
$('#startBtn').onclick = () => act('start').catch((e) => toast(e.message));
for (const b of document.querySelectorAll('#modePicker .mode'))
  b.onclick = () => act('mode', { mode: b.dataset.mode }).catch((e) => toast(e.message));

// ---------- how to ----------
function renderHowto(st) {
  show('howto');
  $('#rewardRule').innerHTML = st.playing === 'competitive'
    ? '<b>Competitive:</b> one shot only. Get <b>Perfect in all 3</b> rounds and you unlock a reward. 🎁'
    : '<b>Casual:</b> just for fun, no rewards. Play as many times as you like.';
  const me = st.players.find((p) => p.id === st.you);
  const online = st.players.filter((p) => p.connected);
  const ready = online.filter((p) => p.ready);
  $('#readyBtn').disabled = !!me?.ready;
  $('#readyBtn').textContent = me?.ready ? 'Ready ✓' : "I'm ready";
  const waiting = online.filter((p) => !p.ready).map((p) => p.name);
  $('#readyStatus').textContent = me?.ready
    ? `${ready.length}/${online.length} ready${waiting.length ? `. Waiting for ${waiting.join(', ')}` : ''}`
    : `${ready.length}/${online.length} ready`;
  $('#skipHowtoBtn').hidden = !(st.hostId === st.you && me?.ready && waiting.length);
}
$('#readyBtn').onclick = () => act('ready').catch((e) => toast(e.message));
$('#skipHowtoBtn').onclick = () => act('skipHowto').catch((e) => toast(e.message));

// ---------- round (countdown + active grill) ----------
// How the chicken looks for each result stage (shown when the smoke clears).
const STAGE_LOOK = {
  raw:     { hi: 'rgb(246,182,166)', lo: 'rgb(215,126,110)', marks: 0 },
  under:   { hi: 'rgb(248,208,156)', lo: 'rgb(216,152,92)',  marks: 0.3 },
  perfect: { hi: 'rgb(244,186,90)',  lo: 'rgb(196,112,40)',  marks: 0.75 },
  over:    { hi: 'rgb(176,98,44)',   lo: 'rgb(108,50,22)',   marks: 0.85 },
  burnt:   { hi: 'rgb(72,46,36)',    lo: 'rgb(28,18,14)',    marks: 0.9 },
};
let svgSeq = 0;
function chickenSvg() {
  const g = 'meat' + ++svgSeq;
  return `<svg class="chicken" viewBox="0 0 240 180" aria-hidden="true">
    <defs><radialGradient id="${g}" cx="40%" cy="38%" r="70%"><stop offset="0" class="meat-hi"/><stop offset="1" class="meat-lo"/></radialGradient></defs>
    <g><rect x="166" y="98" width="46" height="16" rx="8" fill="#f4e7d2"/><circle cx="214" cy="96" r="11" fill="#f4e7d2"/><circle cx="214" cy="116" r="11" fill="#f4e7d2"/></g>
    <path fill="url(#${g})" d="M26 96 C24 52 70 26 114 34 C146 40 164 62 176 84 L184 98 C188 106 186 114 178 118 L166 124 C146 142 116 158 80 156 C46 154 28 132 26 96 Z"/>
    <g class="marks" stroke-linecap="round"><path d="M58 58 L96 142"/><path d="M88 44 L128 138"/><path d="M120 42 L156 120"/></g>
    <ellipse class="shine" cx="78" cy="66" rx="26" ry="12" transform="rotate(-20 78 66)"/>
  </svg>`;
}
const cloudHtml = () => `<div class="cloud" aria-hidden="true">${'<i></i>'.repeat(7)}</div>`;
function paintChicken(host, look) {
  host.style.setProperty('--meat-hi', look.hi);
  host.style.setProperty('--meat-lo', look.lo);
  host.style.setProperty('--marks', look.marks);
}
$('#grillChicken').innerHTML = chickenSvg() + cloudHtml();

// ---------- sound: bell ding at the perfect moment ----------
let actx = null;
function audio() {
  if (!actx) { const AC = window.AudioContext || window.webkitAudioContext; if (AC) actx = new AC(); }
  if (actx && actx.state === 'suspended') actx.resume();
  return actx;
}
// Browsers only allow sound after a user gesture: unlock on any press.
document.addEventListener('pointerdown', audio, true);
document.addEventListener('keydown', audio, true);
function ding() {
  const a = audio();
  if (!a) return;
  const t = a.currentTime;
  const out = a.createGain();
  out.gain.value = 0.6;
  out.connect(a.destination);
  // A struck bell: fundamental plus inharmonic partials, each decaying on its own.
  for (const [ratio, gain, decay] of [[1, 1, 1.8], [2.76, 0.45, 1.1], [5.4, 0.25, 0.7], [8.93, 0.12, 0.4]]) {
    const o = a.createOscillator();
    const g = a.createGain();
    o.type = 'sine';
    o.frequency.value = 1046.5 * ratio;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + 0.005);
    g.gain.exponentialRampToValueAtTime(0.0001, t + decay);
    o.connect(g).connect(out);
    o.start(t);
    o.stop(t + decay + 0.05);
  }
}

function renderRound(st, prev) {
  show('grill');
  const me = st.players.find((p) => p.id === st.you);
  const online = st.players.filter((p) => p.connected);
  $('#roundLabel').textContent = `Round ${st.round + 1}/${st.rounds}`;
  $('#tapCount').textContent = `${online.filter((p) => p.tapped).length}/${online.length} off the grill`;

  if (!S.lr || S.lr.round !== st.round) {
    // Sync: phaseElapsed is measured on the server at send time, so the local
    // grill start is independent of clock skew. Hold time is measured purely locally.
    const grillStart = st.receivedAt + (st.cfg.countdownMs - st.phaseElapsed);
    S.lr = {
      round: st.round, grillStart,
      holding: false, pressAt: null,  // finger currently down, and when it went down
      done: !!me?.tapped,             // result locked in (released, timed out or never started)
      dinged: false, lastCount: null, goShown: false, label: null,
    };
    $('#lockedPanel').hidden = true;
    $('#holdBtn').hidden = false;
    $('#holdBtn').classList.remove('holding');
    $('.grill').classList.remove('off', 'sizzling', 'smoky');
    paintChicken($('#grillChicken'), STAGE_LOOK.raw);
    if (S.lr.done) lockIn('already');
    cancelAnimationFrame(S.raf);
    S.raf = requestAnimationFrame(tick);
  }
  if (S.lr.done) updateWaiting(st);
}

// The hold button's label is the only instruction text on the grill screen.
function setLabel(text) {
  const lr = S.lr;
  if (lr.label === text) return;
  lr.label = text;
  $('#holdBtn').textContent = text;
}

// Cooking starts at GO if already holding, otherwise the moment the player presses.
const cookStart = (lr) => Math.max(lr.pressAt, lr.grillStart);

function tick(now) {
  const lr = S.lr;
  if (!lr) return;
  const overlay = $('#countOverlay');
  const e = now - lr.grillStart;
  const { roundMs, lateStartMs } = S.state.cfg;

  if (e < 0) {
    const n = Math.ceil(-e / 1000);
    if (lr.lastCount !== n) {
      lr.lastCount = n;
      overlay.className = 'overlay';
      overlay.innerHTML = `<span class="num">${n}</span>`;
      buzz(20);
    }
    if (!lr.done) setLabel(lr.holding ? 'Keep holding…' : 'Hold to cook');
  } else if (!lr.goShown) {
    lr.goShown = true;
    overlay.className = 'overlay go';
    overlay.innerHTML = `<span class="num">${S.state.round === 0 ? 'Start cooking da chic! 🔥' : 'Cook! 🔥'}</span>`;
    setTimeout(() => { if (S.lr === lr) overlay.innerHTML = ''; }, 900);
    // Smoke rolls in so nobody can judge the chicken by eye.
    if (!lr.done) $('.grill').classList.add('smoky');
  }

  if (!lr.done && e >= 0) {
    if (lr.holding) {
      const cooked = now - cookStart(lr);
      $('.grill').classList.add('sizzling');
      if (Math.random() < 0.3) spark();
      setLabel('Cooking… let go!');
      if (!lr.dinged && S.state.bellAt != null && cooked >= S.state.bellAt * 1000) {
        lr.dinged = true;
        ding();
        buzz(40);
      }
      if (cooked >= roundMs) {
        // Held for the full 10s: Burnt. Server also treats a missing result as burnt.
        finishHold(null, 'timeout');
      }
    } else {
      $('.grill').classList.remove('sizzling');
      setLabel('Hold to cook');
      if (e >= lateStartMs) {
        // Never put it on the grill: send 0s held, which scores as Raw.
        finishHold(0, 'raw');
      }
    }
  }
  S.raf = requestAnimationFrame(tick);
}

function finishHold(t, how) {
  const lr = S.lr;
  lr.done = true;
  lr.holding = false;
  $('#holdBtn').classList.remove('holding');
  lockIn(how, t);
  buzz([30, 40, 30]);
  const payload = t == null ? null : Math.round(Math.min(t, S.state.cfg.roundMs / 1000) * 1000) / 1000;
  act('tap', { round: lr.round, t: payload }).catch((err) => toast(err.message));
}

function onPress(ev) {
  const lr = S.lr;
  if (!lr || lr.done || lr.holding || S.state?.phase !== 'round') return;
  // Event timestamps share performance.now()'s time origin: most accurate timing.
  lr.pressAt = ev && ev.timeStamp ? ev.timeStamp : performance.now();
  lr.holding = true;
  $('#holdBtn').classList.add('holding');
  buzz(15);
}
function onRelease(ev) {
  const lr = S.lr;
  if (!lr || lr.done || !lr.holding) return;
  const at = ev && ev.timeStamp ? ev.timeStamp : performance.now();
  if (at < lr.grillStart) {
    // Let go during the countdown: no penalty, they can press again.
    lr.holding = false;
    $('#holdBtn').classList.remove('holding');
    return;
  }
  finishHold((at - cookStart(lr)) / 1000, 'release');
}

const pad = $('#holdBtn');
pad.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  try { pad.setPointerCapture(e.pointerId); } catch {}
  onPress(e);
});
pad.addEventListener('pointerup', onRelease);
pad.addEventListener('pointercancel', onRelease);
pad.addEventListener('lostpointercapture', onRelease);
pad.addEventListener('contextmenu', (e) => e.preventDefault()); // long-press menu on mobile
document.addEventListener('keydown', (e) => {
  if ((e.code === 'Space' || e.code === 'Enter') && S.state?.phase === 'round') {
    e.preventDefault();
    if (!e.repeat) onPress(e);
  }
});
document.addEventListener('keyup', (e) => {
  if ((e.code === 'Space' || e.code === 'Enter') && S.state?.phase === 'round') { e.preventDefault(); onRelease(e); }
});
// Switching apps mid-hold counts as letting go.
document.addEventListener('visibilitychange', () => { if (document.hidden) onRelease(); });
window.addEventListener('blur', () => onRelease());

function lockIn(how, t) {
  const g = $('.grill');
  g.classList.remove('sizzling');
  g.classList.add('off', 'smoky'); // stays hidden until the round result
  $('#holdBtn').hidden = true;
  $('#lockedPanel').hidden = false;
  $('#lockedTime').textContent =
    how === 'timeout' ? 'Held it the whole time. 🔥 Toasty!'
    : how === 'raw' ? "Didn't hold in time. Still raw! 🥶"
    : how === 'already' ? 'Already off the grill'
    : `Cooked for ${fmt(t)}`;
  updateWaiting(S.state);
}
function updateWaiting(st) {
  const left = st.players.filter((p) => p.connected && !p.tapped && p.id !== st.you);
  $('#lockedWait').textContent = left.length
    ? `Waiting for ${left.map((p) => p.name).join(', ')}…`
    : 'Plating up the results…';
}
function spark() {
  const host = $('#sizzle');
  const b = document.createElement('b');
  b.style.left = 25 + Math.random() * 50 + '%';
  b.style.top = 40 + Math.random() * 25 + '%';
  b.style.setProperty('--dx', (Math.random() - 0.5) * 80 + 'px');
  b.style.setProperty('--dy', -20 - Math.random() * 60 + 'px');
  host.appendChild(b);
  setTimeout(() => b.remove(), 700);
}
function buzz(p) { try { navigator.vibrate && navigator.vibrate(p); } catch {} }

// ---------- reveal ----------
function renderReveal(st, prev) {
  show('reveal');
  const i = st.round;
  const C = st.centers[i];
  const span = st.cfg.roundMs / 1000;
  $('#revealEyebrow').textContent = `Round ${i + 1} of ${st.rounds}`;

  // Your chicken, revealed from under the smoke.
  if (!prev || prev.phase !== 'reveal' || prev.round !== i) {
    const mineR = st.players.find((p) => p.id === st.you)?.results[i];
    const stage = mineR ? mineR.stage : 'burnt';
    const plate = $('#plate');
    plate.innerHTML = chickenSvg() + cloudHtml() + `<span class="badge ${stage} plate-badge">${STAGE_LABEL[stage]}</span>`;
    paintChicken(plate, STAGE_LOOK[stage]);
    plate.className = 'plate smoky';
    requestAnimationFrame(() => requestAnimationFrame(() => plate.classList.remove('smoky')));
  }
  $('#revealTitle').innerHTML = `The perfect moment was <span class="hot">${fmt(C)}</span>`;

  const pct = (s) => (Math.max(0, Math.min(span, s)) / span) * 100;
  const zones = [
    ['raw', 0, C - 1], ['under', C - 1, C - 0.5], ['perfect', C - 0.5, C + 0.5],
    ['over', C + 0.5, C + 1], ['burnt', C + 1, span],
  ];
  const marks = st.players
    .map((p) => ({ p, r: p.results[i] }))
    .filter((x) => x.r)
    .map((x) => ({ ...x, at: x.r.tap == null ? span : x.r.tap }))
    .sort((a, b) => a.at - b.at);
  let lastPct = -99, row = 0;
  const markHtml = marks.map((m, k) => {
    const left = pct(m.at);
    row = left - lastPct < 7 ? row + 1 : 0;
    lastPct = left;
    return `<div class="tl-mark" style="left:${left}%;top:${40 + row * 26}px;color:${colorFor(m.p.id)};animation-delay:${0.5 + k * 0.08}s">${avatar(m.p)}</div>`;
  }).join('');
  $('#timeline').innerHTML = `
    <div class="tl-bar">${zones.map(([z, a, b]) => `<div style="width:${pct(b) - pct(a)}%;background:var(--z-${z})" title="${STAGE_LABEL[z]}"></div>`).join('')}</div>
    <div class="tl-center" style="left:${pct(C)}%"></div>
    <div class="tl-scale"><span>0s</span><span>5s</span><span>10s</span></div>
    ${markHtml}`;
  $('#timeline').style.marginBottom = `${30 + Math.min(marks.length, 4) * 14}px`;

  const rows = [...st.players].filter((p) => p.results[i]).sort((a, b) => a.results[i].score - b.results[i].score);
  $('#revealList').innerHTML = rows.map((p, k) => {
    const r = p.results[i];
    const detail = r.tap == null ? 'held too long' : r.tap === 0 ? 'never cooked' : `held ${fmt(r.tap)}`;
    return `<li class="${p.id === st.you ? 'me' : ''}" style="animation-delay:${0.2 + k * 0.06}s">
      ${avatar(p)}
      <span class="nm">${esc(p.name)} <span class="tot">${detail}</span></span>
      <span class="badge ${r.stage}">${STAGE_LABEL[r.stage]}</span>
      <span class="sc">${r.stage === 'perfect' ? '0.00s' : '+' + fmt(r.score)}<br><span class="tot">total ${fmt(p.total)}</span></span>
    </li>`;
  }).join('');

  const last = i + 1 >= st.rounds;
  $('#nextLabel').textContent = last ? 'Final results coming up…' : `Round ${i + 2} starting soon…`;
  $('#nextBtn').hidden = st.hostId !== st.you;
  const start = st.receivedAt - st.phaseElapsed;
  clearInterval(S.revealTimer);
  const fill = () => { $('#nextFill').style.width = Math.min(100, ((performance.now() - start) / st.phaseMs) * 100) + '%'; };
  fill();
  S.revealTimer = setInterval(fill, 100);
  if (!prev || prev.phase !== 'reveal') {
    const mine = st.players.find((p) => p.id === st.you)?.results[i];
    if (mine?.stage === 'perfect') buzz([40, 60, 40, 60, 120]);
  }
}
$('#nextBtn').onclick = () => act('next').catch((e) => toast(e.message));

// ---------- podium ----------
function renderPodium(st) {
  show('podium');
  const R = st.ranking || [];
  const byId = Object.fromEntries(st.players.map((p) => [p.id, p]));
  $('#podiumTitle').innerHTML = R[0] ? `Grill master: <span class="hot">${esc(R[0].name)}</span>` : 'Final results';

  const slot = (r, cls) => r ? `<div class="pod ${cls}">${avatar(r)}<span class="nm">${esc(r.name)}</span><span class="sc">${fmt(r.total)}</span><div class="block">${r.rank}</div></div>` : '<div></div>';
  $('#podium').innerHTML = slot(R[1], 'p2') + slot(R[0], 'p1') + slot(R[2], 'p3');
  $('#podium').style.display = R.length ? '' : 'none';

  $('#rankList').innerHTML = R.map((r) => `
    <li class="${r.id === st.you ? 'me' : ''}">
      <span class="rk">${r.rank}</span>
      <span class="nm">${esc(r.name)}${r.id === st.you ? ' (you)' : ''}</span>
      <span class="pf">${r.perfects}/${st.rounds} perfect</span>
      <span class="sc">${fmt(r.total)}</span>
    </li>`).join('');

  $('#groupAvg').hidden = st.groupAvg == null;
  if (st.groupAvg != null) $('#groupAvgVal').textContent = fmt(st.groupAvg);

  $('#againBtn').hidden = st.hostId !== st.you;
  $('#againBtn').textContent = st.playing === 'casual' ? 'Play again' : 'Back to lobby (Casual)';
}

$('#againBtn').onclick = () => act('again').catch((e) => toast(e.message));

boot();
