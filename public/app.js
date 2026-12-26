'use strict';

const $ = (s) => document.querySelector(s);
const params = new URLSearchParams(location.search);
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
  if (name !== 'podium') closeHall(); // e.g. the host started another game
  document.body.dataset.screen = name;
  document.querySelectorAll('.screen').forEach((el) => { el.hidden = el.dataset.screen !== name; });
}

// ---------- how to play (shared by the modal and the pre-game screen) ----------
const RULES_HTML = `<ol class="rules">
  <li><b>3 rounds.</b> Each round you can cook for up to <b>10 seconds</b>.</li>
  <li><b>Press and hold</b> to cook. You can start holding during the 3‑2‑1 countdown.</li>
  <li>Smoke hides the chicken, so <b>listen for the ding</b> 🔔. Let go <b>as fast as you can after the ding</b>. Let go before it and it's undercooked; too slow and it burns.</li>
  <li>The ding comes at a <b>secret</b> time that changes every round. Every player gets a randomised ding.</li>
  <li>Golf scoring, so <b>lowest wins</b>:
    <div class="legend">
      <span class="z z-raw">Raw +5</span>
      <span class="z z-under">Under (just before the ding) +3</span>
      <span class="z z-perfect">Perfect (within 0.25s) 0</span>
      <span class="z z-over">Over: your reaction time</span>
      <span class="z z-burnt">Burnt +5</span>
    </div>
  </li>
</ol>`;
$('#rulesCard').innerHTML = RULES_HTML;
$('#rulesModal').innerHTML = RULES_HTML;
document.querySelectorAll('[data-howto]').forEach((b) => { b.onclick = () => { $('#howtoModal').hidden = false; }; });
$('#howtoClose').onclick = () => { $('#howtoModal').hidden = true; };
$('#howtoModal').onclick = (e) => { if (e.target === e.currentTarget) e.currentTarget.hidden = true; };
function toast(msg, ms = 2500) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t);
  if (ms) toast._t = setTimeout(() => { t.hidden = true; }, ms);
}
function hideToast() { $('#toast').hidden = true; }
function avatar(p) {
  return `<span class="avatar">${esc(p.name.slice(0, 1).toUpperCase())}</span>`;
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

// Seats are kept in localStorage (not sessionStorage) so a phone that killed the tab, or a
// player who reopens the link, lands back in the same game instead of a dead end.
const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* private mode */ } },
};
const savedSeat = (code) => store.get('cdc:' + code);
function saveSession() {
  store.set('cdc:' + S.code, { token: S.token, id: S.id });
  history.replaceState(null, '', `/?room=${S.code}`);
}
function forgetSession() { store.del('cdc:' + S.code); }
// Last name and phone used, so a dropped player can be put straight back in.
const savedMe = () => store.get('cdc:me');
const saveMe = (name, phone) => store.set('cdc:me', { name, phone });

// Accepts "ab12", " AB 12 ", or a pasted join link.
function cleanCode(v) {
  const s = String(v || '').trim();
  const m = s.match(/[?&](?:join|room)=([A-Za-z0-9]+)/);
  return (m ? m[1] : s).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
}
function fatal(msg, title = 'Hmm, the grill went cold') {
  stopLive();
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

  const room = cleanCode(params.get('room'));
  const join = cleanCode(params.get('join'));

  if (room) {
    const saved = savedSeat(room);
    if (saved) { Object.assign(S, { code: room }, saved); return connect(); }
    history.replaceState(null, '', `/?join=${room}`);
    return bootJoin(room);
  }
  if (join) {
    const saved = savedSeat(join);
    if (saved) { Object.assign(S, { code: join }, saved); history.replaceState(null, '', `/?room=${join}`); return connect(); }
    return bootJoin(join);
  }

  const orderId = getOrderId();

  // One group per order: if this order already started one, don't offer the start screen again.
  try {
    const o = await api(`/api/orders/${encodeURIComponent(orderId)}`);
    if (o.used) {
      if (o.code) {
        // The game is still running: rejoin it (host's saved session) or join as a player.
        const saved = savedSeat(o.code);
        if (saved) { Object.assign(S, { code: o.code }, saved); history.replaceState(null, '', `/?room=${o.code}`); return connect(); }
        history.replaceState(null, '', `/?join=${o.code}`);
        return bootJoin(o.code);
      }
      return fatal('Each order can only start one group, and this order has already had its game. Thanks for playing!', 'This order has already played');
    }
  } catch { /* if the check fails, the server still refuses a second group */ }

  $('#orderIdLabel').textContent = '#' + orderId;
  show('start');
  $('#startGo').onclick = () => show('order');
  $('#orderBack').onclick = () => show('start');
  $('#startJoin').onclick = () => bootJoin(null);
  $('#startBoard').onclick = () => {
    sessionStorage.setItem('cdc:back', location.pathname + location.search); // so the leaderboard can offer a way back
    location.href = '/leaderboard';
  };
  loadOutlets();
  $('#hostForm').onsubmit = async (e) => {
    e.preventDefault();
    $('#hostErr').textContent = '';
    const btn = e.submitter; btn.disabled = true;
    try {
      saveMe($('#hostName').value.trim(), $('#hostPhone').value.trim());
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

// code = from the QR / link. null = typed in by hand (from the start page's "Join with a code").
async function bootJoin(code) {
  const typed = !code;
  $('#joinCodeField').hidden = !typed;
  $('#joinCodeLine').hidden = typed;
  $('#joinBack').hidden = !typed;
  $('#joinCode').required = typed;
  $('#joinGroupLabel').textContent = 'Group';
  $('#joinErr').textContent = '';
  const me = savedMe();
  if (me) {
    if (!$('#joinName').value) $('#joinName').value = me.name || '';
    if (!$('#joinPhone').value) $('#joinPhone').value = me.phone || '';
  }
  show('join');
  if (typed) {
    $('#joinCode').value = '';
    $('#joinCode').focus();
  } else {
    $('#joinCodeLabel').textContent = code;
    try {
      const info = await api(`/api/rooms/${code}`);
      if (info.groupName) $('#joinGroupLabel').textContent = info.groupName;
      if (info.phase !== 'lobby') $('#joinErr').textContent = 'This game already started. Ask the host to play again.';
    } catch (err) { $('#joinErr').textContent = err.message; }
  }
  $('#joinBack').onclick = () => show('start');
  $('#joinForm').onsubmit = async (e) => {
    e.preventDefault();
    $('#joinErr').textContent = '';
    const c = typed ? cleanCode($('#joinCode').value) : code;
    if (typed) $('#joinCode').value = c;
    if (c.length !== 4) { $('#joinErr').textContent = 'Lobby codes are 4 letters and numbers, like K7QP'; return; }
    const btn = e.submitter; if (btn) btn.disabled = true;
    try {
      const name = $('#joinName').value.trim(), phone = $('#joinPhone').value.trim();
      saveMe(name, phone);
      const r = await api(`/api/rooms/${c}/join`, { name, phone });
      Object.assign(S, { code: r.code, token: r.token, id: r.id });
      saveSession();
      connect();
    } catch (err) { $('#joinErr').textContent = err.message; }
    if (btn) btn.disabled = false;
  };
}

// ---------- live connection ----------
// EventSource's own retry is unreliable on phones: after the screen locks or the browser is
// switched away, iOS Safari often leaves it stuck "connecting" forever, and if the server has
// dropped the player it just keeps failing. So we watch the stream ourselves and reconnect.
const LIVE = { lastMsg: 0, retryTimer: 0, tries: 0, watch: 0, checking: false };
const STALE_MS = 15000;   // server pings every 5s; 3 missed = dead

function stopLive() {
  clearTimeout(LIVE.retryTimer);
  clearInterval(LIVE.watch);
  if (S.es) { S.es.onerror = null; S.es.close(); S.es = null; }
}

function connect() {
  stopLive();
  const es = new EventSource(`/api/rooms/${S.code}/stream?token=${encodeURIComponent(S.token)}`);
  S.es = es;
  LIVE.lastMsg = Date.now();
  const alive = () => { LIVE.lastMsg = Date.now(); LIVE.tries = 0; hideToast(); };
  es.onopen = alive;
  es.addEventListener('ping', alive);
  es.onmessage = (e) => { alive(); render(JSON.parse(e.data)); };
  es.onerror = () => { if (S.es === es) reconnectSoon(); };
  LIVE.watch = setInterval(() => {
    if (S.es === es && Date.now() - LIVE.lastMsg > STALE_MS) reconnectSoon();
  }, 3000);
}

function reconnectSoon(delay) {
  if (!S.code) return;
  stopLive();
  toast('Reconnecting…', 0);
  const wait = delay ?? Math.min(1000 * 2 ** LIVE.tries, 8000);
  LIVE.tries++;
  LIVE.retryTimer = setTimeout(checkAndReconnect, wait);
}

async function checkAndReconnect() {
  if (LIVE.checking || !S.code) return;
  LIVE.checking = true;
  try {
    const r = await fetch(`/api/rooms/${S.code}/me?token=${encodeURIComponent(S.token)}`, { cache: 'no-store' });
    if (r.ok) return connect();
    const j = await r.json().catch(() => ({}));
    if (r.status !== 404) return reconnectSoon();          // server hiccup: try again
    if (!j.room) {                                          // whole game is gone (ended, or server restarted)
      forgetSession();
      return fatal('This game has ended. Ask the host to start a new one.');
    }
    // The game is still on but we were dropped (phone was away too long): put us straight back in.
    forgetSession();
    const me = savedMe();
    if (me?.name && me?.phone) {
      try {
        const back = await api(`/api/rooms/${S.code}/join`, { name: me.name, phone: me.phone });
        Object.assign(S, { token: back.token, id: back.id });
        saveSession();
        return connect();
      } catch { /* fall through to the join form */ }
    }
    hideToast();
    const code = S.code;
    S.token = null;
    history.replaceState(null, '', `/?join=${code}`);
    bootJoin(code);
  } catch {
    reconnectSoon();                                        // offline: keep trying
  } finally {
    LIVE.checking = false;
  }
}

// Coming back to the tab / getting signal back: don't wait for the backoff.
function wakeUp() {
  if (!S.code || !S.token || document.visibilityState === 'hidden') return;
  if (!S.es || S.es.readyState !== EventSource.OPEN || Date.now() - LIVE.lastMsg > 6000) {
    LIVE.tries = 0;
    reconnectSoon(0);
  }
}
document.addEventListener('visibilitychange', wakeUp);
window.addEventListener('pageshow', wakeUp);
window.addEventListener('online', wakeUp);
window.addEventListener('focus', wakeUp);

// ---------- render dispatcher ----------
function render(st) {
  const prev = S.state;
  S.state = st;
  st.receivedAt = performance.now();
  if (st.phase !== 'round') { cancelAnimationFrame(S.raf); S.lr = null; stopSizzle(); }
  if (st.phase !== 'reveal') { clearInterval(S.revealTimer); clearTimeout(S.popupTimer); }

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
  $('#lobbyGroup').textContent = st.groupName || 'Group';
  const host = st.players.find((p) => p.id === st.hostId);
  $('#qrHost').textContent = host ? host.name : 'Host';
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

  // Host: tapping a mode starts the game in that mode. Players wait.
  $('#qrBtn').hidden = !isHost;
  $('#modePicker').hidden = !isHost;
  $('#lobbyWait').hidden = isHost;
  if (!isHost) setQrView(false);
  const casual = $('#modePicker [data-mode="casual"]');
  const comp = $('#modePicker [data-mode="competitive"]');
  casual.disabled = S.starting;
  comp.disabled = S.starting || st.competitiveUsed || online < need;
  $('#compDesc').textContent = st.competitiveUsed
    ? 'Leaderboard mode is done for this group. Scores are saved.'
    : online < need
      ? `Leaderboard mode needs ${need}+ players. Casual works solo.`
      : 'Leaderboard mode: one shot per group, scores are saved.';
  const leave = $('#leaveBtn img'), label = isHost ? 'Close lobby' : 'Exit lobby';
  if (leave.alt !== label) {
    leave.alt = label;
    leave.src = `assets/lobby/${isHost ? 'close' : 'exit'}-button.svg`;
  }
}
function setQrView(on) {
  $('#lobbyMain').hidden = on;
  $('#qrView').hidden = !on;
  $('#qrBack').hidden = !on;
  $('#leaveBtn').hidden = on;
}
$('#qrBtn').onclick = () => setQrView(true);
$('#qrBack').onclick = () => setQrView(false);
for (const b of document.querySelectorAll('#modePicker [data-mode]')) {
  b.onclick = async () => {
    if (S.starting) return;
    S.starting = true;
    if (S.state) renderLobby(S.state);
    try {
      await act('mode', { mode: b.dataset.mode });
      await act('start');
    } catch (e) { toast(e.message); }
    S.starting = false;
    if (S.state?.phase === 'lobby') renderLobby(S.state);
  };
}
async function leaveGame() {
  stopLive();
  try { await act('leave'); } catch { /* leaving anyway */ }
  forgetSession();
  S.code = null;
  fatal('Thanks for grilling with us!', 'See you next time');
}
$('#leaveBtn').onclick = leaveGame;
$('#closeBtn').onclick = leaveGame;

// ---------- how to ----------
function renderHowto(st) {
  show('howto');
  $('#rewardRule').innerHTML = st.playing === 'competitive'
    ? '<b>Competitive:</b> one shot only.'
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
// Chicken art for each result stage (shown when the smoke clears).
const CHICKEN_IMG = (stage) => `assets/chicken/${stage}.svg`;
// Preload them so the reveal never waits on a download.
for (const st of ['raw', 'under', 'perfect', 'over', 'burnt']) { const i = new Image(); i.src = CHICKEN_IMG(st); }

// ---------- sound: bell ding at the perfect moment ----------
// iPhone silent switch: Safari puts Web Audio in the "ambient" category by default,
// which the switch mutes. Asking for "playback" (iOS 17+) makes the bell ring anyway.
// GUESS: older iOS (16 and below) only escapes the switch while an <audio> element
// is playing, so we also loop a near-silent clip from the first tap as a fallback.
let actx = null;
let keepAlive = null;
function silentWav() {
  // 0.5s of silence, 8kHz mono 8-bit, built in code so there is no extra file to ship.
  const n = 4000, b = new Uint8Array(44 + n), v = new DataView(b.buffer);
  const w = (o, str) => [...str].forEach((c, i) => (b[o + i] = c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + n, true); w(8, 'WAVEfmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 8000, true);
  v.setUint32(28, 8000, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true);
  w(36, 'data'); v.setUint32(40, n, true); b.fill(128, 44);
  return URL.createObjectURL(new Blob([b], { type: 'audio/wav' }));
}
function audio() {
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch {}
  if (!actx) { const AC = window.AudioContext || window.webkitAudioContext; if (AC) actx = new AC(); }
  // 'interrupted' is iOS's state after a call, Siri or locking the phone.
  if (actx && actx.state !== 'running') {
    const p = actx.resume();
    if (p && p.catch) p.catch(() => {});
    // WebKit only fully unlocks once something is played inside the tap: one silent sample.
    try {
      const src = actx.createBufferSource();
      src.buffer = actx.createBuffer(1, 1, 22050);
      src.connect(actx.destination);
      src.start(0);
    } catch {}
  }
  if (actx) { loadSizzle(); loadBell(); }
  if (!navigator.audioSession && !keepAlive) {
    keepAlive = new Audio(silentWav());
    keepAlive.loop = true;
    keepAlive.setAttribute('playsinline', '');
    keepAlive.play().catch(() => { keepAlive = null; }); // try again on the next tap
  }
  return actx;
}
// Browsers only allow sound after a user gesture. On phones a finger going DOWN
// does not count (pointerdown/touchstart): Safari and Chrome only accept the
// finger coming UP (touchend/pointerup/click). Listening on pointerdown alone is
// why the bell stayed silent on iPhones. Try on all of them; extra calls are cheap.
for (const ev of ['pointerdown', 'pointerup', 'touchend', 'click', 'keydown']) {
  document.addEventListener(ev, audio, { capture: true, passive: true });
}
// Coming back to the tab after a call or the lock screen: try to wake the audio.
document.addEventListener('visibilitychange', () => { if (!document.hidden && actx) audio(); });

// Bluetooth headphones play sound late (often 150-300ms on AirPods), which would
// count against the player. Where the browser reports it (Safari 18.4+, recent
// Chrome), start the bell that much early so it is *heard* on time. Capped so a
// bogus reading can't give the cue away. GUESS: 400ms cap.
function outputLagMs() {
  if (!actx) return 0;
  const s = (actx.outputLatency || 0) + (actx.baseLatency || 0);
  return Math.min(Math.max(s * 1000, 0), 400);
}

// The real bell: the person's bell recording, struck twice so it stands out from
// the decoys. Scoring time is the FIRST strike; the second one is just extra.
const BELL = {
  url: 'assets/sounds/bell.mp3',
  startS: 0.075,     // skip the file's silent lead-in so the strike lands on time
  secondRingS: 0.7,  // second strike this long after the first (mid-ring; it fades out by ~1.5s)
  volume: 1,
};
let bellBuf = null, bellLoading = false;
function loadBell() {
  if (bellBuf || bellLoading || !actx) return;
  bellLoading = true;
  fetch(BELL.url)
    .then((r) => r.arrayBuffer())
    .then((b) => new Promise((res, rej) => actx.decodeAudioData(b, res, rej)))
    .then((buf) => { bellBuf = buf; })
    .catch(() => { bellLoading = false; });
}
function realBell() {
  const a = audio();
  if (!a) return;
  if (!bellBuf) return ding(); // file not loaded yet: fall back to the synth bell
  const t = a.currentTime;
  const out = a.createGain();
  out.gain.value = BELL.volume;
  out.connect(a.destination);
  for (const at of [t, t + BELL.secondRingS]) {
    const src = a.createBufferSource();
    src.buffer = bellBuf;
    src.connect(out);
    src.start(at, BELL.startS);
  }
}

// Synth bell: now only used for the decoys (with DECOY settings) and as a fallback.
function ding({ volume = 0.6, pitch = 1046.5, length = 1 } = {}) {
  const a = audio();
  if (!a) return;
  const t = a.currentTime;
  const out = a.createGain();
  out.gain.value = volume;
  out.connect(a.destination);
  // A struck bell: fundamental plus inharmonic partials, each decaying on its own.
  for (const [ratio, gain, d] of [[1, 1, 1.8], [2.76, 0.45, 1.1], [5.4, 0.25, 0.7], [8.93, 0.12, 0.4]]) {
    const decay = d * length;
    const o = a.createOscillator();
    const g = a.createGain();
    o.type = 'sine';
    o.frequency.value = pitch * ratio;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + 0.005);
    g.gain.exponentialRampToValueAtTime(0.0001, t + decay);
    o.connect(g).connect(out);
    o.start(t);
    o.stop(t + decay + 0.05);
  }
}

// ---------- decoy dings: softer fake bells to throw players off ----------
// Client-only sound: the server never hears about them, so they cannot change scores.
// Times are measured like the real bell, from when this player started cooking.
// Each phone picks fresh random gaps every round, so nobody can learn the pattern.
const DECOY = {
  minGapMs: 800,     // shortest random gap (from the start of the cook, then between decoys)
  maxGapMs: 2200,    // longest random gap
  keepClearMs: 700,  // skip any decoy closer than this to the real bell
  // Decoys stay the old synth bell, played once, so they sound different from the real one.
  volume: 0.15,      // synth at full is 0.6
  pitch: 1318.5,     // E6
  length: 0.35,      // short single ring
};
// Decoys only come before the real bell, never after it.
function decoyTimes(bellMs) {
  const out = [];
  const gap = () => DECOY.minGapMs + Math.random() * (DECOY.maxGapMs - DECOY.minGapMs);
  for (let t = gap(); t < bellMs - DECOY.keepClearMs; t += gap()) out.push(t);
  return out;
}

// ---------- grill sizzle: background loop from GO until the player lets go ----------
// Decoded into Web Audio (not an <audio> tag) so it shares the bell's iPhone
// silent-switch handling and loops without a gap.
const SIZZLE = { url: 'assets/sounds/grill-sizzle.mp3', volume: 0.35, fadeS: 0.3 };
let sizzleBuf = null, sizzleLoading = false, sizzleSrc = null, sizzleGain = null;
function loadSizzle() {
  if (sizzleBuf || sizzleLoading || !actx) return;
  sizzleLoading = true;
  fetch(SIZZLE.url)
    .then((r) => r.arrayBuffer())
    // Callback form: older Safari has no promise version of decodeAudioData.
    .then((b) => new Promise((res, rej) => actx.decodeAudioData(b, res, rej)))
    .then((buf) => { sizzleBuf = buf; })
    .catch(() => { sizzleLoading = false; }); // try again on the next tap
}
function startSizzle() {
  if (sizzleSrc || !actx || !sizzleBuf) return;
  const t = actx.currentTime;
  sizzleGain = actx.createGain();
  sizzleGain.gain.setValueAtTime(0.0001, t);
  sizzleGain.gain.exponentialRampToValueAtTime(SIZZLE.volume, t + SIZZLE.fadeS);
  sizzleGain.connect(actx.destination);
  sizzleSrc = actx.createBufferSource();
  sizzleSrc.buffer = sizzleBuf;
  sizzleSrc.loop = true;
  // Skip the mp3's silent padding at each end so the loop has no hole.
  sizzleSrc.loopStart = 0.06;
  sizzleSrc.loopEnd = sizzleBuf.duration - 0.03;
  sizzleSrc.connect(sizzleGain);
  sizzleSrc.start(t, 0.06);
}
function stopSizzle() {
  if (!sizzleSrc) return;
  const t = actx.currentTime;
  sizzleGain.gain.cancelScheduledValues(t);
  sizzleGain.gain.setValueAtTime(sizzleGain.gain.value, t);
  sizzleGain.gain.linearRampToValueAtTime(0, t + 0.25);
  sizzleSrc.stop(t + 0.3);
  sizzleSrc = null;
  sizzleGain = null;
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
      dinged: false, buzzed: false, lastCount: null, goShown: false, label: null,
      decoys: st.bellAt != null ? decoyTimes(st.bellAt * 1000) : [], // ms, popped as they play
    };
    stopSizzle();
    $('#lockedPanel').hidden = true;
    $('#holdBtn').hidden = false;
    $('#holdBtn').classList.remove('holding');
    $('.grill').classList.remove('off', 'sizzling', 'smoky');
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
    startSizzle(); // no-op once playing; retries each frame if the file is still loading
    if (lr.holding) {
      const cooked = now - cookStart(lr);
      $('.grill').classList.add('sizzling');
      if (Math.random() < 0.3) spark();
      setLabel('Cooking… let go!');
      if (S.state.bellAt != null) {
        const bellMs = S.state.bellAt * 1000;
        // Sound goes out early by the headphone lag; the buzz stays on the true moment.
        if (!lr.dinged && cooked >= bellMs - outputLagMs()) { lr.dinged = true; realBell(); }
        if (!lr.buzzed && cooked >= bellMs) { lr.buzzed = true; buzz(40); }
        // Decoys: same headphone-lag offset as the bell, no buzz, and never after the bell.
        if (!lr.dinged && lr.decoys.length && cooked >= lr.decoys[0] - outputLagMs()) {
          lr.decoys.shift();
          ding(DECOY);
        }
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
  stopSizzle();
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
  b.style.setProperty('--dx', (Math.random() - 0.5) * 5 + 'rem');
  b.style.setProperty('--dy', -1.25 - Math.random() * 3.75 + 'rem');
  host.appendChild(b);
  setTimeout(() => b.remove(), 700);
}
function buzz(p) { try { navigator.vibrate && navigator.vibrate(p); } catch {} }

// ---------- reveal ----------
// Verdict copy for each stage, from the Game screens designs.
const POPUP = {
  raw: { sprites: [['red', 's-left']], html: `
    <h2>It's clucking raw!</h2>
    <p>Our chicken can take much more heat than that.</p>
    <div class="tags"><span class="tag">Flame-grilled</span><span class="tag">is in the name!</span></div>` },
  under: { sprites: [['green', 's-right']], html: `
    <h2>Uh Oh!</h2>
    <p>you took it off the grill before the ding. Wait for the bell!</p>
    <div class="tags"><span class="tag">Don't be in</span><span class="tag">such a hurry!</span></div>` },
  perfect: { sprites: [['yellow', 's-left2'], ['green', 's-right']], html: `
    <img class="box-art" src="assets/result/textbox-perfect.svg" alt="Congrats! You nailed it! You've earned the title of Flame-Grill Master! Crispy Skin, Juicy and Tender, Golden-Brown Perfection.">` },
  over: { sprites: [['red', 's-left2']], html: `
    <h2>Oh dear…</h2>
    <p>seems like you left it grilling for longer than you should have.</p>
    <p>Don't let the chicken</p>
    <div class="tags"><span class="tag">have the</span><span class="tag">last laugh!</span></div>` },
  burnt: { sprites: [['yellow', 's-right']], html: `
    <h2>Oops!</h2>
    <div class="tags"><span class="tag">There's no chicken</span><span class="tag">left to grill…</span></div>
    <p>seems like a couple grilling sessions are due.</p>` },
};

function renderReveal(st, prev) {
  show('reveal');
  const i = st.round;
  const C = st.centers[i];
  const me = st.players.find((p) => p.id === st.you);
  const mineR = me?.results[i];
  const stage = mineR ? mineR.stage : 'burnt';

  if (!prev || prev.phase !== 'reveal' || prev.round !== i) {
    // Round tracker: your chicken from each round so far, dots for rounds to come.
    $('#roundsTrack').innerHTML = Array.from({ length: st.rounds }, (_, k) => {
      const r = me?.results[k];
      if (k > i || !r) return '<i></i>';
      return `<img src="${CHICKEN_IMG(r.stage)}" alt="Round ${k + 1}: ${STAGE_LABEL[r.stage]}" class="${k === i ? 'now' : ''}">`;
    }).join('');

    // 1) Smoke clears to show your chicken. 2) The verdict pops up over a blurred grill.
    const scene = $('#scene');
    const chick = $('#sceneChicken');
    chick.src = CHICKEN_IMG(stage);
    chick.alt = `Your chicken: ${STAGE_LABEL[stage]}`;
    scene.classList.remove('clear', 'blur');
    chick.classList.remove('in');
    $('#popupWrap').classList.remove('show');
    requestAnimationFrame(() => requestAnimationFrame(() => { scene.classList.add('clear'); chick.classList.add('in'); }));
    clearTimeout(S.popupTimer);
    S.popupTimer = setTimeout(() => { scene.classList.add('blur'); $('#popupWrap').classList.add('show'); }, 3000);

    const pop = POPUP[stage];
    const sprites = pop.sprites.map(([c, pos]) => `<span class="sprite sprite-${c} ${pos}" aria-hidden="true"></span>`).join('');
    const scoreLine = !mineR ? ''
      : `<p class="score">${stage === 'perfect' ? 'Spot on' : `<b>+${fmt(mineR.score)}</b>`} · total <b>${fmt(me.total)}</b> · ding was at <b>${fmt(C)}</b></p>`;
    $('#popup').className = `popup popup-${stage}`;
    $('#popup').innerHTML = `<div class="box">${sprites}${pop.html}</div>${scoreLine}`;
    if (stage === 'perfect') buzz([40, 60, 40, 60, 120]);
  }

  // Everyone else's result this round, as small chips under the verdict.
  const rows = [...st.players].filter((p) => p.results[i] && st.players.length > 1)
    .sort((a, b) => a.results[i].score - b.results[i].score);
  $('#revealList').innerHTML = rows.map((p) => {
    const r = p.results[i];
    return `<li class="${p.id === st.you ? 'me' : ''}">${avatar(p)}${esc(p.name)} <span class="badge ${r.stage}">${STAGE_LABEL[r.stage]}</span></li>`;
  }).join('');

  const last = i + 1 >= st.rounds;
  $('#nextLabel').textContent = last ? 'Final results coming up…' : `Round ${i + 2} starting soon…`;
  $('#nextBtn').hidden = st.hostId !== st.you;
  const start = st.receivedAt - st.phaseElapsed;
  clearInterval(S.revealTimer);
  const fill = () => { $('#nextFill').style.width = Math.min(100, ((performance.now() - start) / st.phaseMs) * 100) + '%'; };
  fill();
  S.revealTimer = setInterval(fill, 100);
}
$('#nextBtn').onclick = () => act('next').catch((e) => toast(e.message));

// ---------- group leaderboard ----------
function renderPodium(st) {
  show('podium');
  const R = st.ranking || [];
  $('#podiumGroup').textContent = `${st.groupName || 'Group'}'s lobby`;
  $('#rankList').innerHTML = R.map((r) => `
    <li class="${r.id === st.you ? 'me' : ''}">
      ${avatar(r)}
      <span class="nm">${esc(r.name)}${r.id === st.you ? ' (you)' : ''}<small>${fmt(r.total)} · ${r.perfects}/${st.rounds} perfect</small></span>
      <span class="rk">#${r.rank}</span>
    </li>`).join('');

  $('#groupAvg').hidden = st.groupAvg == null;
  if (st.groupAvg != null) $('#groupAvgVal').textContent = fmt(st.groupAvg);

  $('#againBtn').hidden = st.hostId !== st.you;
  $('#againBtn').textContent = st.playing === 'casual' ? 'Play again' : 'Play again (Casual)';
  $('#hallBtn').hidden = !st.hall;
}

// ---------- Hall of Flames (after a competitive game) ----------
// The leaderboard page in a frame, so the live game connection isn't dropped while looking at it.
function openHall() {
  const { outletId, groupId } = S.state.hall;
  const frame = document.createElement('iframe');
  frame.title = 'Hall of Flames';
  frame.src = `/leaderboard?outlet=${outletId}&dates=week&group=${groupId}`;
  $('#hall').replaceChildren(frame);
  $('#hall').hidden = false;
}
function closeHall() {
  $('#hall').hidden = true;
  $('#hall').replaceChildren(); // also ends the leaderboard's own live connection
}
$('#hallBtn').onclick = openHall;
window.addEventListener('message', (e) => {
  if (e.origin === location.origin && e.data === 'hall:close') closeHall();
});

$('#againBtn').onclick = () => act('again').catch((e) => toast(e.message));

boot();
