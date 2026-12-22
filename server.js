'use strict';
// Nandos Game — multiplayer post-order grill game.
// Zero-dependency Node server: static files + JSON API + Server-Sent Events.

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const dbStore = require('./db');

// Connected once at startup (see the bottom of this file), so requiring it from tests doesn't touch the database.
let store = null;
const db = () => { if (!store) throw new Error('Database not connected'); return store; };

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const CFG = {
  rounds: 3,
  roundMs: 10000,       // 0.00s – 10.00s on the grill
  countdownMs: 3000,    // 3..2..1 before every round (players may already start holding)
  lateStartMs: 3000,    // must start holding within 3s of GO, otherwise it counts as Raw
  graceMs: 2500,        // network grace before missing taps count as burnt
  revealMs: 9000,       // round result screen
  howtoMaxMs: 60000,    // auto-start if someone never presses Ready
  maxPlayers: 10,
  competitiveMinPlayers: 2,
  centerMinMs: 4000,    // Perfect_Center range from the spec: 4.00 – 8.50
  centerMaxMs: 8500,
  penalty: 5,           // flat +5.00s for Raw / Burnt
  earlyPenalty: 3,      // flat +3.00s for Under (let go just before the bell: a guess)
  perfectMs: 250,       // Perfect = let go within 0.25s AFTER the bell
  earlyMs: 500,         // up to 0.5s before the bell = Under, earlier = Raw
  lateMs: 1000,         // more than 1s after the bell = Burnt
  lobbyDropMs: 60000,   // drop players who left the lobby (long enough to survive a phone lock or app switch)
  hostHandoffMs: 10000, // pass host to someone else if host disappears
};

// Admin login. Override with ADMIN_USER / ADMIN_PASS env vars before going live.
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || '123123';
const ADMIN_SESSION_MS = 12 * 3600e3;
const adminSessions = new Map();  // token -> expiresAt
const loginFails = new Map();     // ip -> { n, since }

const ORDER_USED = 'This order already has a group. Each order can only start one group.';

const rooms = new Map();          // code -> room

// ---------- helpers ----------
const rid = (n = 16) => crypto.randomBytes(n).toString('hex');
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 4; i++) c += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    if (!rooms.has(c)) return c;
  }
}
function cleanName(s) {
  return String(s || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 16);
}
function cleanGroupName(s) {
  return String(s || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 24);
}
function cleanPhone(s) {
  const phone = String(s || '').replace(/[\s\-()]/g, '');
  return /^\+?\d{8,15}$/.test(phone) ? phone : null;
}
const r2 = (ms) => Math.round(ms / 10) / 100; // ms -> seconds, 2dp

// Reaction scoring: the bell rings at centerMs, and Perfect rewards letting go quickly AFTER it.
// Letting go before the bell is a guess and always costs more than being slow.
// Integer milliseconds avoid float edge cases at zone boundaries.
function scoreTap(tapMs, centerMs) {
  if (tapMs == null) {
    return { stage: 'burnt', score: CFG.penalty, dev: (CFG.roundMs - centerMs) / 1000, tap: null };
  }
  const reactMs = tapMs - centerMs;        // negative = let go before the bell
  const devMs = Math.abs(reactMs);
  let stage, score;
  if (reactMs < -CFG.earlyMs) { stage = 'raw'; score = CFG.penalty; }
  else if (reactMs < 0) { stage = 'under'; score = CFG.earlyPenalty; }
  else if (reactMs <= CFG.perfectMs) { stage = 'perfect'; score = 0; }
  else if (reactMs <= CFG.lateMs) { stage = 'over'; score = r2(reactMs); }
  else { stage = 'burnt'; score = CFG.penalty; }
  return { stage, score, dev: devMs / 1000, tap: tapMs / 1000 };
}

function totals(p) {
  let total = 0, dev = 0, perfects = 0;
  for (const r of p.results) { total += r.score; dev += r.dev; if (r.stage === 'perfect') perfects++; }
  return { total: Math.round(total * 100) / 100, dev, perfects };
}

// ---------- room lifecycle ----------
function createRoom(orderId, groupId, outletId) {
  const room = {
    code: newCode(),
    orderId,
    groupId,          // game_groups.group_id in the database
    outletId,
    mode: null,       // 'casual' | 'competitive', chosen by the host in the lobby
    playing: null,    // mode of the game in progress
    competitiveUsed: false, // each group gets one competitive game
    createdAt: Date.now(),
    lastActive: Date.now(),
    hostId: null,
    phase: 'lobby',
    phaseStartedAt: Date.now(),
    phaseMs: 0,
    round: -1,
    taps: new Map(),  // playerId -> tapMs|null for the current round
    players: new Map(),
    ranking: null,
    timer: null,
  };
  rooms.set(room.code, room);
  return room;
}

function addPlayer(room, name, phone, playerId) {
  const p = {
    id: rid(4), token: rid(16), name, phone, playerId, ready: false,
    conns: new Set(), connected: false, lastSeen: Date.now(),
    results: [],
    centers: [],      // this player's own secret Perfect_Center per round (ms), only revealed after each round
  };
  room.players.set(p.id, p);
  if (!room.hostId) room.hostId = p.id;
  return p;
}

function findByToken(room, token) {
  for (const p of room.players.values()) if (p.token === token) return p;
  return null;
}
const connectedPlayers = (room) => [...room.players.values()].filter((p) => p.connected);

function setPhase(room, phase, ms, next) {
  clearTimeout(room.timer);
  room.phase = phase;
  room.phaseStartedAt = Date.now();
  room.phaseMs = ms || 0;
  room.timer = ms && next ? setTimeout(next, ms) : null;
  broadcast(room);
}

function startGame(room) {
  room.playing = room.mode;
  room.ranking = null;
  for (const p of room.players.values()) {
    p.results = []; p.ready = false;
    // Every player gets their own random bell each round, so nobody can copy a neighbour's.
    p.centers = Array.from({ length: CFG.rounds }, () =>
      // random C between 4.00 and 8.50, 2dp → stored as integer ms (multiple of 10)
      (CFG.centerMinMs / 10 + crypto.randomInt((CFG.centerMaxMs - CFG.centerMinMs) / 10 + 1)) * 10
    );
  }
  setPhase(room, 'howto', CFG.howtoMaxMs, () => startRound(room, 0));
}

function startRound(room, i) {
  room.round = i;
  room.taps = new Map();
  // Hold time is measured from GO (or from a late press), so allow for the latest possible start.
  setPhase(room, 'round', CFG.countdownMs + CFG.lateStartMs + CFG.roundMs + CFG.graceMs, () => endRound(room));
}

function endRound(room) {
  if (room.phase !== 'round') return;
  for (const p of room.players.values()) {
    const tap = room.taps.has(p.id) ? room.taps.get(p.id) : null;
    p.results[room.round] = scoreTap(tap, p.centers[room.round]);
  }
  const last = room.round + 1 >= CFG.rounds;
  setPhase(room, 'reveal', CFG.revealMs, () => (last ? finish(room) : startRound(room, room.round + 1)));
}

function finish(room) {
  const list = [...room.players.values()].map((p) => ({ id: p.id, name: p.name, ...totals(p) }));
  // Golf scoring: lowest total wins; raw deviation is the silent tie-breaker.
  list.sort((a, b) => a.total - b.total || a.dev - b.dev);
  list.forEach((r, i) => { r.rank = i + 1; delete r.dev; });
  room.ranking = list;
  // Group average of everyone's total (golf score, lower is better).
  room.groupAvg = list.length ? Math.round((list.reduce((s, r) => s + r.total, 0) / list.length) * 100) / 100 : null;
  if (room.playing === 'competitive') {
    // Scores are saved for the one competitive game only; casual is just for fun.
    // Saved in the background so the podium shows straight away; one retry if the database hiccups.
    const rows = list.map((r) => ({ ...r, playerId: room.players.get(r.id).playerId }));
    const { groupId, groupAvg } = room;
    const save = () => db().saveScores(groupId, rows, groupAvg);
    save().catch(() => new Promise((ok) => setTimeout(ok, 2000)).then(save))
      .then(boardChanged)
      .then(() => console.log(`[db] group=${groupId} competitive scores saved (${rows.length} players, avg ${groupAvg})`))
      .catch((e) => console.error(`[db] group=${groupId} saving scores failed:`, e.message));
  }
  setPhase(room, 'podium', 0, null);
}

function backToLobby(room) {
  for (const [id, p] of room.players) if (!p.connected) room.players.delete(id);
  for (const p of room.players.values()) { p.results = []; p.ready = false; }
  room.round = -1;
  room.ranking = null;
  if (room.mode === 'competitive') room.mode = null; // used up, host picks again (casual only)
  room.playing = null;
  setPhase(room, 'lobby', 0, null);
}

// ---------- views (per viewer, secrets stay server-side) ----------
function viewFor(room, viewer) {
  const done = room.phase === 'reveal' || room.phase === 'podium' ? room.round + 1 : Math.max(room.round, 0);
  const view = {
    code: room.code,
    groupName: room.groupName,
    orderId: room.orderId,
    phase: room.phase,
    round: room.round,
    rounds: CFG.rounds,
    phaseElapsed: Date.now() - room.phaseStartedAt,
    phaseMs: room.phaseMs,
    cfg: { countdownMs: CFG.countdownMs, lateStartMs: CFG.lateStartMs, roundMs: CFG.roundMs, penalty: CFG.penalty, maxPlayers: CFG.maxPlayers, competitiveMinPlayers: CFG.competitiveMinPlayers },
    mode: room.mode,
    playing: room.playing,
    competitiveUsed: room.competitiveUsed,
    you: viewer.id,
    hostId: room.hostId,
    centers: viewer.centers.slice(0, done).map((ms) => ms / 1000),
    players: [...room.players.values()].map((p) => {
      const results = p.results.slice(0, done);
      return {
        id: p.id, name: p.name, ready: p.ready, connected: p.connected,
        tapped: room.phase === 'round' ? room.taps.has(p.id) : undefined,
        results: results.map((r) => ({ stage: r.stage, score: r.score, tap: r.tap })),
        total: Math.round(results.reduce((s, r) => s + r.score, 0) * 100) / 100,
        perfects: results.filter((r) => r.stage === 'perfect').length,
      };
    }),
    ranking: room.ranking,
    groupAvg: room.phase === 'podium' ? room.groupAvg : undefined,
    // For the Hall of Flames button after a competitive game.
    hall: room.phase === 'podium' && room.playing === 'competitive' ? { outletId: room.outletId, groupId: room.groupId } : undefined,
  };
  // The bell rings at the bullseye, so this player's target goes to their phone when the round starts
  // (the client schedules the ding from its own hold timer). Later rounds stay secret.
  if (room.phase === 'round') view.bellAt = viewer.centers[room.round] / 1000;
  return view;
}

function send(room, p) {
  if (!p.conns.size) return;
  const msg = `data: ${JSON.stringify(viewFor(room, p))}\n\n`;
  for (const res of p.conns) res.write(msg);
}
function broadcast(room) {
  room.lastActive = Date.now();
  for (const p of room.players.values()) send(room, p);
}

// ---------- live leaderboard ----------
// The ranking is kept in memory and only re-read from the database after something changes,
// so the number of people watching makes no difference to database usage.
const BOARD_ROWS = 50;
const boardViewers = new Set(); // open leaderboard pages
let board = null;               // Promise of the full ranking, or null when it needs re-reading
function getBoard() {
  if (!board) {
    const p = db().leaderboard();
    board = p;
    p.catch(() => { if (board === p) board = null; });
  }
  return board;
}
function boardChanged() {
  board = null;
  for (const res of boardViewers) res.write('event: changed\ndata: 1\n\n');
}

// ---------- actions ----------
async function handleAction(room, p, body) {
  const isHost = room.hostId === p.id;
  switch (body.type) {
    case 'mode': {
      if (!isHost) return [403, 'Only the host can choose the mode'];
      if (room.phase !== 'lobby') return [409, 'Game already started'];
      if (body.mode !== 'casual' && body.mode !== 'competitive') return [400, 'Unknown mode'];
      if (body.mode === 'competitive' && room.competitiveUsed) return [409, 'This group has already played its competitive game'];
      room.mode = body.mode;
      broadcast(room);
      return [200];
    }
    case 'start':
      if (!isHost) return [403, 'Only the host can start'];
      if (room.phase !== 'lobby') return [409, 'Game already started'];
      if (!room.mode) return [409, 'Choose Casual or Competitive first'];
      if (room.mode === 'competitive') {
        if (connectedPlayers(room).length < CFG.competitiveMinPlayers)
          return [409, `Competitive needs at least ${CFG.competitiveMinPlayers} players`];
        // The database check takes a moment; stop a double-tap on Start from running it twice.
        if (room.starting) return [409, 'Starting…'];
        room.starting = true;
        let ok;
        try { ok = await db().startCompetitive(room.groupId); }
        catch (e) { console.error('[db] start competitive failed:', e.message); return [503, "Couldn't reach the database. Try again."]; }
        finally { room.starting = false; }
        if (!ok) {
          room.competitiveUsed = true; room.mode = null; broadcast(room);
          return [409, 'This group has already played its competitive game'];
        }
        room.competitiveUsed = true;
        console.log(`[db] group=${room.groupId} competitive game started`);
        if (room.phase !== 'lobby') return [200]; // nothing else can start it meanwhile, but be safe
      }
      startGame(room);
      return [200];
    case 'ready':
      if (room.phase !== 'howto') return [200];
      p.ready = true;
      if (connectedPlayers(room).every((x) => x.ready)) startRound(room, 0);
      else broadcast(room);
      return [200];
    case 'skipHowto':
      if (!isHost || room.phase !== 'howto') return [403, 'Not allowed'];
      startRound(room, 0);
      return [200];
    case 'tap': {
      if (room.phase !== 'round' || body.round !== room.round) return [409, 'Round is not active'];
      if (room.taps.has(p.id)) return [200];
      let tapMs = null;
      if (body.t !== null) {
        const t = Number(body.t);
        if (!Number.isFinite(t) || t < 0) return [400, 'Bad tap'];
        tapMs = Math.round(t * 1000);
        if (tapMs > CFG.roundMs) tapMs = null; // timed out == burnt
      }
      room.taps.set(p.id, tapMs);
      if (connectedPlayers(room).every((x) => room.taps.has(x.id))) endRound(room);
      else broadcast(room);
      return [200];
    }
    case 'next':
      if (!isHost || room.phase !== 'reveal') return [403, 'Not allowed'];
      if (room.round + 1 >= CFG.rounds) finish(room); else startRound(room, room.round + 1);
      return [200];
    case 'again':
      if (!isHost || room.phase !== 'podium') return [403, 'Not allowed'];      backToLobby(room);
      return [200];
    case 'leave':
      room.players.delete(p.id);
      for (const res of p.conns) res.end();
      if (room.hostId === p.id) room.hostId = connectedPlayers(room)[0]?.id || [...room.players.keys()][0] || null;
      broadcast(room);
      return [200];
    default:
      return [400, 'Unknown action'];
  }
}

// ---------- housekeeping ----------
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    let changed = false;
    for (const [id, p] of room.players) {
      if (!p.connected && room.phase === 'lobby' && now - p.lastSeen > CFG.lobbyDropMs) {
        room.players.delete(id); changed = true;
      }
    }
    const host = room.players.get(room.hostId);
    if (!host || (!host.connected && now - host.lastSeen > CFG.hostHandoffMs)) {
      const next = connectedPlayers(room)[0];
      if (next && next.id !== room.hostId) { room.hostId = next.id; changed = true; }
    }
    if (changed) broadcast(room);
    const idle = connectedPlayers(room).length === 0 && now - room.lastActive > 30 * 60e3;
    if (idle || now - room.createdAt > 3 * 3600e3) { clearTimeout(room.timer); rooms.delete(code); }
  }
  for (const room of rooms.values())
    for (const p of room.players.values()) for (const res of p.conns) res.write('event: ping\ndata: 1\n\n');
  for (const res of boardViewers) res.write(': ping\n\n');
}, 5000).unref();

// ---------- HTTP ----------
function json(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 10e3) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
  });
}
function lanAddress() {
  if (process.env.PUBLIC_HOST) return process.env.PUBLIC_HOST;
  const all = [];
  for (const list of Object.values(os.networkInterfaces()))
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) all.push(a.address);
  // Prefer normal Wi-Fi/LAN ranges over VPN / CGNAT (e.g. Tailscale 100.x) addresses.
  const rank = (ip) => (/^192\.168\./.test(ip) ? 0 : /^10\./.test(ip) ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3);
  all.sort((a, b) => rank(a) - rank(b));
  return all[0] || 'localhost';
}

// ---------- admin ----------
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const sameText = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
function cookie(req, name) {
  const m = (req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'));
  return m ? m[1] : null;
}
function isAdmin(req) {
  const t = cookie(req, 'cdc_admin');
  const exp = t && adminSessions.get(t);
  if (!exp) return false;
  if (exp < Date.now()) { adminSessions.delete(t); return false; }
  return true;
}
function cleanOutletName(s) {
  return String(s || '').replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 60);
}

async function handleAdmin(req, res, parts) {
  const route = `${req.method} ${parts[0] || ''}`;

  // On Render (and most hosts) the site is HTTPS behind a proxy: mark the cookie HTTPS-only there.
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';

  if (route === 'POST login') {
    // Behind a proxy every request comes from the proxy, so use the visitor's address it passes on.
    const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
    const f = loginFails.get(ip);
    if (f && f.n >= 10 && Date.now() - f.since < 15 * 60e3) return json(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
    const body = await readBody(req);
    // Check both so a wrong username takes as long as a wrong password.
    const ok = sameText(body.username, ADMIN_USER) & sameText(body.password, ADMIN_PASS);
    if (!ok) {
      const cur = f && Date.now() - f.since < 15 * 60e3 ? f : { n: 0, since: Date.now() };
      cur.n++; loginFails.set(ip, cur);
      return json(res, 401, { error: 'Wrong username or password' });
    }
    loginFails.delete(ip);
    const token = rid(24);
    adminSessions.set(token, Date.now() + ADMIN_SESSION_MS);
    res.setHeader('Set-Cookie', `cdc_admin=${token}; HttpOnly; SameSite=Strict; Path=/api/admin; Max-Age=${ADMIN_SESSION_MS / 1000}${secure}`);
    return json(res, 200, { ok: true });
  }
  if (route === 'POST logout') {
    adminSessions.delete(cookie(req, 'cdc_admin'));
    res.setHeader('Set-Cookie', `cdc_admin=; HttpOnly; SameSite=Strict; Path=/api/admin; Max-Age=0${secure}`);
    return json(res, 200, { ok: true });
  }

  if (!isAdmin(req)) return json(res, 401, { error: 'Please log in' });

  if (route === 'GET overview') return json(res, 200, await db().adminOverview());

  if (route === 'POST outlets' && !parts[1]) {
    const name = cleanOutletName((await readBody(req)).name);
    if (!name) return json(res, 400, { error: 'Enter an outlet name' });
    return json(res, 200, { id: await db().addOutlet(name) });
  }
  if (route === 'POST outlets' && parts[1] && parts[2] === 'delete') {
    const id = Number(parts[1]);
    const result = Number.isInteger(id) ? await db().deleteOutlet(id) : null;
    if (!result) return json(res, 404, { error: 'Outlet not found' });
    console.log(`[admin] outlet ${id} ${result}`);
    boardChanged();
    return json(res, 200, { result });
  }
  if (route === 'POST outlets' && parts[1]) {
    const id = Number(parts[1]);
    const name = cleanOutletName((await readBody(req)).name);
    if (!name) return json(res, 400, { error: 'Enter an outlet name' });
    if (!Number.isInteger(id) || !(await db().renameOutlet(id, name))) return json(res, 404, { error: 'Outlet not found' });
    boardChanged();
    return json(res, 200, { ok: true });
  }
  // Renames also reach games being played right now.
  if (route === 'POST players' && parts[1]) {
    const id = Number(parts[1]);
    const name = cleanName((await readBody(req)).name);
    if (!name) return json(res, 400, { error: 'Enter a player name' });
    if (!Number.isInteger(id) || !(await db().renamePlayer(id, name))) return json(res, 404, { error: 'Player not found' });
    for (const room of rooms.values()) {
      const p = [...room.players.values()].find((x) => x.playerId === id);
      if (!p) continue;
      p.name = name;
      for (const r of room.ranking || []) if (r.id === p.id) r.name = name;
      broadcast(room);
    }
    return json(res, 200, { ok: true });
  }
  if (route === 'POST groups' && parts[1]) {
    const id = Number(parts[1]);
    const name = cleanGroupName((await readBody(req)).name);
    if (!name) return json(res, 400, { error: 'Enter a group name' });
    const ids = Number.isInteger(id) ? await db().renameGroup(id, name) : [];
    if (!ids.length) return json(res, 404, { error: 'Group not found' });
    for (const room of rooms.values()) if (ids.includes(room.groupId)) { room.groupName = name; broadcast(room); }
    boardChanged();
    return json(res, 200, { renamed: ids.length });
  }
  json(res, 404, { error: 'Not found' });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.otf': 'font/otf', '.woff2': 'font/woff2', '.mp3': 'audio/mpeg' };
function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html'
    : pathname === '/admin' || pathname === '/admin/' ? 'admin.html'
    : pathname === '/leaderboard' || pathname === '/leaderboard/' ? 'leaderboard.html'
    : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return json(res, 403, { error: 'Forbidden' });
  fs.readFile(file, (err, buf) => {
    if (err) return json(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

// Any error (e.g. the database being unreachable) becomes a friendly 500 instead of crashing the server.
const server = http.createServer((req, res) => {
  route(req, res).catch((e) => {
    console.error(`[error] ${req.method} ${req.url}:`, e.message);
    if (!res.headersSent) json(res, 500, { error: 'Something went wrong. Please try again.' });
    else res.end();
  });
});

async function route(req, res) {
  const url = new URL(req.url, 'http://x');
  const parts = url.pathname.split('/').filter(Boolean); // ['api','rooms',code,...]

  if (parts[0] !== 'api') return serveStatic(req, res, url.pathname);

  if (req.method === 'GET' && parts[1] === 'info') {
    return json(res, 200, { lanUrl: `http://${lanAddress()}:${PORT}` });
  }

  if (parts[1] === 'admin') return handleAdmin(req, res, parts.slice(2));

  // GET /api/orders/:orderId → has this order already started a group? (and its live game code, if still running)
  if (req.method === 'GET' && parts[1] === 'orders' && parts[2]) {
    const orderId = String(parts[2]);
    const live = [...rooms.values()].find((r) => r.orderId === orderId);
    return json(res, 200, { used: await db().orderHasGroup(orderId), code: live ? live.code : null });
  }

  if (req.method === 'GET' && parts[1] === 'outlets') {
    return json(res, 200, { outlets: await db().listOutlets() });
  }

  // GET /api/leaderboard?outlet=<id>|all[&since=<ISO time>][&until=<ISO time, not included>][&group=<group id>] → top groups by competitive average (lowest first)
  // GET /api/leaderboard/stream → tells open leaderboard pages when to fetch again
  if (req.method === 'GET' && parts[1] === 'leaderboard') {
    if (parts[2] === 'stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
      });
      res.write('retry: 2000\n\n');
      boardViewers.add(res);
      req.on('close', () => boardViewers.delete(res));
      return;
    }
    const outlet = url.searchParams.get('outlet') || 'all';
    // The page works out where its days start and end, because the server's clock may be in another time zone.
    const time = (key) => {
      const text = url.searchParams.get(key);
      if (!text) return null;
      const d = new Date(text);
      return isNaN(d) ? undefined : d.toISOString().slice(0, 19).replace('T', ' '); // same format as the database
    };
    const since = time('since'), until = time('until');
    if (since === undefined || until === undefined) return json(res, 400, { error: 'Invalid date' });
    // Filter first, so the board shows a group's best score at that outlet and within those dates.
    const all = await getBoard();
    const groups = dbStore.bestPerTeam(all.filter((g) =>
      (outlet === 'all' || String(g.outletId) === outlet) && (!since || g.playedAt >= since) && (!until || g.playedAt < until)));
    const body = { total: groups.length, groups: groups.slice(0, BOARD_ROWS) };
    // Where one group stands, even below the rows shown. null until its score is saved.
    const asked = url.searchParams.get('group');
    if (asked) {
      const mine = all.find((g) => String(g.groupId) === asked);
      const rank = mine ? groups.findIndex((g) => g.id === mine.id) + 1 : 0;
      body.you = rank ? { rank, ...groups[rank - 1] } : null;
    }
    return json(res, 200, body);
  }

  if (parts[1] !== 'rooms') return json(res, 404, { error: 'Not found' });

  // POST /api/rooms  {orderId, name, phone, outletId?}
  if (req.method === 'POST' && parts.length === 2) {
    const body = await readBody(req);
    const orderId = String(body.orderId || '');
    const name = cleanName(body.name);
    const phone = cleanPhone(body.phone);
    if (!/^[\w-]{1,32}$/.test(orderId)) return json(res, 400, { error: 'Missing order session' });
    if (!name) return json(res, 400, { error: 'Enter your name' });
    if (!phone) return json(res, 400, { error: 'Enter a valid phone number' });
    // The host picks the outlet; people joining inherit it from the group.
    const outletId = Number(body.outletId);
    if (body.outletId == null || body.outletId === '') return json(res, 400, { error: 'Choose your outlet' });
    if (!Number.isInteger(outletId) || !(await db().getOutlet(outletId))) return json(res, 400, { error: 'Unknown outlet' });
    const groupName = cleanGroupName(body.groupName);
    if (!groupName) return json(res, 400, { error: 'Enter a group name' });
    if (await db().orderHasGroup(orderId)) return json(res, 409, { error: ORDER_USED });
    const playerId = await db().savePlayer(phone, name);
    const groupId = await db().createGroup(playerId, outletId, groupName, orderId);
    if (groupId == null) return json(res, 409, { error: ORDER_USED });
    const room = createRoom(orderId, groupId, outletId);
    room.groupName = groupName;
    const p = addPlayer(room, name, phone, playerId);
    console.log(`[db] group=${groupId} host player=${playerId} outlet=${outletId}`);
    return json(res, 200, { code: room.code, token: p.token, id: p.id });
  }

  const room = rooms.get(String(parts[2] || '').toUpperCase());
  if (!room) return json(res, 404, { error: 'That group game has ended or the code is wrong' });

  // GET /api/rooms/:code
  if (req.method === 'GET' && parts.length === 3) {
    return json(res, 200, { code: room.code, phase: room.phase, players: room.players.size, groupName: room.groupName });
  }

  // POST /api/rooms/:code/join  {name}
  if (req.method === 'POST' && parts[3] === 'join') {
    const body = await readBody(req);
    const name = cleanName(body.name);
    const phone = cleanPhone(body.phone);
    if (!name) return json(res, 400, { error: 'Enter your name' });
    if (!phone) return json(res, 400, { error: 'Enter a valid phone number' });
    // Same phone number as someone already in the game: that's them coming back (closed tab,
    // new browser, phone killed the page). Give them their seat back instead of refusing.
    const back = [...room.players.values()].find((x) => x.phone === phone);
    if (back) {
      back.name = name;
      console.log(`[db] group=${room.groupId} rejoined player=${back.playerId}`);
      broadcast(room);
      return json(res, 200, { code: room.code, token: back.token, id: back.id });
    }
    if (room.phase !== 'lobby') return json(res, 409, { error: 'This game already started — ask the host to play again' });
    if (room.players.size >= CFG.maxPlayers) return json(res, 409, { error: 'This group is full' });
    const playerId = await db().savePlayer(phone, name);
    const p = addPlayer(room, name, phone, playerId);
    console.log(`[db] group=${room.groupId} joined player=${playerId}`);
    broadcast(room);
    return json(res, 200, { code: room.code, token: p.token, id: p.id });
  }

  // GET /api/rooms/:code/me?token= → is this token still a player here? (lets a phone tell
  // "network blip, retry" apart from "you were dropped" before it reopens the live stream)
  if (req.method === 'GET' && parts[3] === 'me') {
    const p = findByToken(room, url.searchParams.get('token'));
    if (!p) return json(res, 404, { error: 'Not in this game', room: true, phase: room.phase });
    return json(res, 200, { ok: true, phase: room.phase });
  }

  // GET /api/rooms/:code/stream?token=
  if (req.method === 'GET' && parts[3] === 'stream') {
    const p = findByToken(room, url.searchParams.get('token'));
    if (!p) return json(res, 404, { error: 'Not in this game' });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
    });
    res.write('retry: 1500\n\n');
    p.conns.add(res);
    p.connected = true;
    p.lastSeen = Date.now();
    broadcast(room);
    req.on('close', () => {
      p.conns.delete(res);
      if (!p.conns.size) {
        p.connected = false;
        p.lastSeen = Date.now();
        // A player dropping out mid-round shouldn't stall everyone else.
        if (room.phase === 'round' && connectedPlayers(room).length &&
            connectedPlayers(room).every((x) => room.taps.has(x.id))) endRound(room);
        else if (room.phase === 'howto' && connectedPlayers(room).length &&
            connectedPlayers(room).every((x) => x.ready)) startRound(room, 0);
        else broadcast(room);
      }
    });
    return;
  }

  // POST /api/rooms/:code/action  {token, type, ...}
  if (req.method === 'POST' && parts[3] === 'action') {
    const body = await readBody(req);
    const p = findByToken(room, body.token);
    if (!p) return json(res, 404, { error: 'Not in this game' });
    const [status, error] = await handleAction(room, p, body);
    return json(res, status, error ? { error } : { ok: true });
  }

  json(res, 404, { error: 'Not found' });
}

module.exports = { scoreTap, CFG };
if (require.main === module) {
  // Connect to the database (and create tables if needed) before accepting players.
  dbStore.open().then((s) => {
    store = s;
    server.listen(PORT, () => {
      console.log(`\n  Nandos Game is running`);
      console.log(`  Database: ${dbStore.describe()}`);
      console.log(`  Admin:   http://localhost:${PORT}/admin`);
      console.log(`  Live leaderboard: http://localhost:${PORT}/leaderboard`);
      console.log(`  Local:   http://localhost:${PORT}/?order=DEMO123`);
      console.log(`  Network: http://${lanAddress()}:${PORT}/?order=DEMO123  (phones on the same Wi-Fi)\n`);
    });
  }).catch((e) => {
    console.error(`\n  Could not connect to the database (${dbStore.describe()}):\n  ${e.message}\n`);
    console.error('  On Render, check TURSO_DATABASE_URL and TURSO_AUTH_TOKEN in the Environment settings.\n');
    process.exit(1);
  });
}
