'use strict';
// Nandos Game admin: players, groups and outlets.

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dash = '<span class="dash">—</span>';
const num = (v) => (v == null ? dash : esc(v));
// SQLite stores UTC "YYYY-MM-DD HH:MM:SS"; show it in the admin's local time.
const when = (s) => {
  if (!s) return dash;
  const d = new Date(s.replace(' ', 'T') + 'Z');
  return esc(d.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }));
};

let data = { players: [], groups: [], outlets: [] };
let tab = 'players';
let editing = null;  // id being renamed in the open tab (player, group or outlet)
let deleting = null; // outlet id waiting for delete confirmation

async function api(path, body) {
  const res = await fetch('/api/admin/' + path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== 'login') { showLogin(); throw new Error('Please log in'); }
  if (!res.ok) throw new Error(json.error || 'Something went wrong');
  return json;
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 2200);
}

// ---------- login ----------
function showLogin() {
  $('#appView').hidden = true;
  $('#loginView').hidden = false;
  $('#pass').value = '';
  $('#user').focus();
}
$('#loginForm').onsubmit = async (e) => {
  e.preventDefault();
  const btn = e.submitter; btn.disabled = true;
  $('#loginErr').textContent = '';
  try {
    await api('login', { username: $('#user').value, password: $('#pass').value });
    await load();
  } catch (err) { $('#loginErr').textContent = err.message; }
  btn.disabled = false;
};
$('#logoutBtn').onclick = async () => { await api('logout', {}).catch(() => {}); showLogin(); };

// ---------- data ----------
async function load() {
  data = await api('overview');
  $('#loginView').hidden = true;
  $('#appView').hidden = false;
  render();
}
$('#refreshBtn').onclick = () => load().then(() => toast('Up to date')).catch((e) => toast(e.message));

// ---------- tabs + search ----------
for (const b of document.querySelectorAll('.tabs button')) {
  b.onclick = () => {
    tab = b.dataset.tab;
    editing = deleting = null;
    document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
    document.querySelectorAll('.panel').forEach((p) => (p.hidden = p.dataset.panel !== tab));
    $('#search').placeholder = { players: 'Search name or phone…', groups: 'Search group name, host or outlet…', outlets: 'Search outlets…' }[tab] || '';
    $('#toolbar').hidden = tab === 'leaderboard'; // the leaderboard has its own filters
    render();
  };
}
$('#search').oninput = () => render();
const matches = (...fields) => {
  const q = $('#search').value.trim().toLowerCase();
  return !q || fields.some((f) => String(f ?? '').toLowerCase().includes(q));
};

// ---------- render ----------
function render() {
  const { players, groups, outlets } = data;
  $('#nPlayers').textContent = players.length;
  $('#nGroups').textContent = groups.length;
  const activeOutlets = outlets.filter((o) => !o.deleted_at).length;
  $('#nOutlets').textContent = activeOutlets;

  const comp = groups.filter((g) => g.competitive_played).length;
  const perfect = players.reduce((s, p) => s + (p.perfect_games || 0), 0);
  $('#stats').innerHTML = [
    [players.length, 'Players'],
    [groups.length, 'Groups'],
    [comp, 'Competitive games'],
    [perfect, '3/3 Perfect results'],
    [activeOutlets, 'Outlets'],
  ].map(([n, l]) => `<div class="stat"><b>${n}</b><span>${l}</span></div>`).join('');

  if (tab === 'players') renderPlayers();
  if (tab === 'groups') renderGroups();
  if (tab === 'outlets') renderOutlets();
  $('#nBoard').textContent = data.groups.filter((g) => g.competitive_avg_score != null).length;
  syncOutletFilter();
  if (tab === 'leaderboard') renderBoard();
}

// ---------- leaderboard ----------
// Local calendar date "YYYY-MM-DD" for a Date.
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const utc = (s) => new Date(s.replace(' ', 'T') + 'Z'); // SQLite UTC text -> Date

function syncOutletFilter() {
  const sel = $('#lbOutlet');
  const cur = sel.value;
  sel.innerHTML = '<option value="">All outlets</option>' +
    // Deleted outlets stay filterable here while they still have games on record.
    data.outlets.filter((o) => !o.deleted_at || o.groups)
      .map((o) => `<option value="${o.outlet_id}">${esc(o.name)}${o.deleted_at ? ' (deleted)' : ''}</option>`).join('');
  if (data.outlets.some((o) => String(o.outlet_id) === cur)) sel.value = cur;
}

function renderBoard() {
  const outlet = $('#lbOutlet').value;
  let from = $('#lbFrom').value, to = $('#lbTo').value;
  if (from && to && from > to) [from, to] = [to, from]; // picked backwards: just swap

  const rows = data.groups
    .filter((g) => g.competitive_avg_score != null)
    .filter((g) => !outlet || String(g.outlet_id) === outlet)
    .filter((g) => {
      const day = ymd(utc(g.competitive_played_at)); // compare in the admin's local time
      return (!from || day >= from) && (!to || day <= to);
    })
    // Golf scoring: lowest group score is best. Earlier game wins a tie.
    .sort((a, b) => a.competitive_avg_score - b.competitive_avg_score ||
      a.competitive_played_at.localeCompare(b.competitive_played_at));

  // Equal scores share a rank (1, 2, 2, 4).
  let rank = 0;
  rows.forEach((g, i) => {
    if (i === 0 || g.competitive_avg_score !== rows[i - 1].competitive_avg_score) rank = i + 1;
    g._rank = rank;
  });

  const outletName = outlet ? data.outlets.find((o) => String(o.outlet_id) === outlet)?.name : 'all outlets';
  const dateText = from && to ? (from === to ? `on ${fmtDay(from)}` : `from ${fmtDay(from)} to ${fmtDay(to)}`)
    : from ? `since ${fmtDay(from)}` : to ? `up to ${fmtDay(to)}` : 'all time';
  $('#lbSummary').innerHTML = `${rows.length} competitive ${rows.length === 1 ? 'game' : 'games'} · ${esc(outletName)} · ${dateText}. Lower group score is better.`;

  const medal = ['🥇', '🥈', '🥉'];
  $('#boardBody').innerHTML = rows.length ? rows.map((g) => `
    <tr class="${g._rank <= 3 ? 'medal-row' : ''}">
      <td class="num rank">${g._rank <= 3 ? `<span class="medal">${medal[g._rank - 1]}</span>` : g._rank}</td>
      <td><b>${g.name ? esc(g.name) : dash}</b><span class="sub">Group #${g.group_id}</span></td>
      <td class="num score">${g.competitive_avg_score.toFixed(2)}</td>
      <td class="num">${g.scores.length}</td>
      <td>${esc(g.host_name) || dash}<span class="sub">${esc(g.host_phone)}</span></td>
      <td>${g.outlet_name ? esc(g.outlet_name) : dash}</td>
      <td>${when(g.competitive_played_at)}</td>
    </tr>`).join('') : emptyRow(7, 'No competitive games match these filters.');

  // Highlight the preset that matches the current dates, if any.
  document.querySelectorAll('.presets .btn').forEach((b) => b.classList.toggle('on', presetDates(b.dataset.range).join() === [$('#lbFrom').value, $('#lbTo').value].join()));
}
const fmtDay = (s) => new Date(s + 'T00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

function presetDates(range) {
  if (range === 'all') return ['', ''];
  const today = new Date();
  if (range === 'today') return [ymd(today), ymd(today)];
  if (range === 'week') { // Monday to Sunday
    const monday = new Date(today); monday.setDate(today.getDate() - (today.getDay() || 7) + 1);
    const sunday = new Date(monday); sunday.setDate(monday.getDate() + 6);
    return [ymd(monday), ymd(sunday)];
  }
  const start = new Date(today); start.setDate(today.getDate() - (Number(range) - 1));
  return [ymd(start), ymd(today)];
}
document.querySelectorAll('.presets .btn').forEach((b) => {
  b.onclick = () => { [$('#lbFrom').value, $('#lbTo').value] = presetDates(b.dataset.range); renderBoard(); };
});
for (const id of ['#lbOutlet', '#lbFrom', '#lbTo']) $(id).onchange = () => renderBoard();

const emptyRow = (cols, msg) => `<tr class="empty"><td colspan="${cols}">${msg}</td></tr>`;

// Name with a Rename button, or the box to type a new one.
function nameCell(id, name, max) {
  return editing === id
    ? `<div class="rename"><input class="cell-input rename-input" maxlength="${max}" value="${esc(name)}" aria-label="New name">
        <button class="btn btn-primary btn-sm" data-save="${id}">Save</button>
        <button class="btn btn-ghost btn-sm" data-cancel>Cancel</button></div>`
    : `<div class="rename"><b>${name ? esc(name) : dash}</b><button class="btn btn-ghost btn-xs" data-edit="${id}">Rename</button></div>`;
}
const renameInput = () => $('.panel:not([hidden]) .rename-input');
function focusRename() {
  const input = renameInput();
  if (!input) return;
  input.focus(); input.select();
  input.onkeydown = (e) => {
    if (e.key === 'Enter') saveRename(editing);
    if (e.key === 'Escape') { editing = null; render(); }
  };
}

function renderPlayers() {
  const rows = data.players.filter((p) => matches(p.name, p.phone, p.player_id));
  $('#playersBody').innerHTML = rows.length ? rows.map((p) => `
    <tr>
      <td class="id">${p.player_id}</td>
      <td>${nameCell(p.player_id, p.name, 16)}</td>
      <td>${esc(p.phone)}</td>
      <td class="num">${p.groups_hosted}</td>
      <td class="num">${p.competitive_games}</td>
      <td class="num">${p.wins || 0}</td>
      <td class="num">${p.best_score == null ? dash : p.best_score.toFixed(2)}</td>
      <td class="num">${p.perfect_games || 0}</td>
      <td>${when(p.created_at)}</td>
    </tr>`).join('') : emptyRow(9, data.players.length ? 'No players match your search.' : 'No players yet.');
  focusRename();
}

function renderGroups() {
  const rows = data.groups.filter((g) => matches(g.group_id, g.name, g.host_name, g.host_phone, g.outlet_name));
  $('#groupsBody').innerHTML = rows.length ? rows.map((g) => `
    <tr>
      <td class="id">${g.group_id}</td>
      <td>${nameCell(g.group_id, g.name, 24)}</td>
      <td>${esc(g.host_name) || dash}<span class="sub">#${g.host_player_id} · ${esc(g.host_phone)}</span></td>
      <td>${g.outlet_name ? esc(g.outlet_name) : dash}</td>
      <td>${g.competitive_played
        ? `<span class="badge yes">Played</span><span class="sub">${when(g.competitive_played_at)}</span>`
        : '<span class="badge no">Not yet</span>'}</td>
      <td class="num">${g.competitive_avg_score != null
        ? `<b>${g.competitive_avg_score.toFixed(2)}</b><span class="sub">${g.scores.length} players</span>`
        : (g.competitive_played ? '<span class="muted">Not finished</span>' : dash)}</td>
      <td>${when(g.created_at)}</td>
    </tr>`).join('') : emptyRow(7, data.groups.length ? 'No groups match your search.' : 'No groups yet.');
  focusRename();
}

function renderOutlets() {
  const active = data.outlets.filter((o) => !o.deleted_at);
  const rows = active.filter((o) => matches(o.name, o.outlet_id));
  $('#outletsBody').innerHTML = rows.length ? rows.map((o) => deleting === o.outlet_id ? `
    <tr class="confirm-row">
      <td class="id">${o.outlet_id}</td>
      <td colspan="4">
        <b>Delete "${esc(o.name)}"?</b>
        <span class="sub">${o.groups
          ? `It has ${o.groups} ${o.groups === 1 ? 'group' : 'groups'}, so it will be hidden from new games but kept in past results and the leaderboard.`
          : 'No games were played here, so it will be removed completely.'}</span>
      </td>
      <td><div class="row-actions">
        <button class="btn btn-danger btn-sm" data-confirm-delete="${o.outlet_id}">Delete</button>
        <button class="btn btn-ghost btn-sm" data-cancel>Cancel</button>
      </div></td>
    </tr>` : editing === o.outlet_id ? `
    <tr>
      <td class="id">${o.outlet_id}</td>
      <td colspan="4"><input class="cell-input rename-input" maxlength="60" value="${esc(o.name)}"></td>
      <td><div class="row-actions">
        <button class="btn btn-primary btn-sm" data-save="${o.outlet_id}">Save</button>
        <button class="btn btn-ghost btn-sm" data-cancel>Cancel</button>
      </div></td>
    </tr>` : `
    <tr>
      <td class="id">${o.outlet_id}</td>
      <td>${esc(o.name)}</td>
      <td class="num">${o.groups}</td>
      <td class="num">${o.competitive_games}</td>
      <td>${when(o.created_at)}</td>
      <td><div class="row-actions">
        <button class="btn btn-ghost btn-sm" data-edit="${o.outlet_id}">Rename</button>
        <button class="btn btn-ghost btn-sm btn-del" data-delete="${o.outlet_id}">Delete</button>
      </div></td>
    </tr>`).join('') : emptyRow(6, active.length ? 'No outlets match your search.' : 'No outlets yet. Add one above.');

  focusRename();
}

$('#playersBody').onclick = $('#groupsBody').onclick = $('#outletsBody').onclick = (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.edit) { editing = Number(b.dataset.edit); deleting = null; render(); }
  if (b.dataset.save) saveRename(Number(b.dataset.save));
  if (b.dataset.delete) { deleting = Number(b.dataset.delete); editing = null; render(); }
  if (b.dataset.confirmDelete) confirmDelete(Number(b.dataset.confirmDelete), b);
  if (b.hasAttribute('data-cancel')) { editing = null; deleting = null; render(); }
};

async function confirmDelete(id, btn) {
  const name = data.outlets.find((o) => o.outlet_id === id)?.name || 'Outlet';
  btn.disabled = true;
  try {
    const { result } = await api(`outlets/${id}/delete`, {});
    deleting = null;
    await load();
    toast(result === 'removed' ? `Deleted "${name}"` : `Deleted "${name}" (past games keep its name)`);
  } catch (err) { toast(err.message); btn.disabled = false; }
}

async function saveRename(id) {
  const what = { players: 'player', groups: 'group', outlets: 'outlet' }[tab];
  const name = renameInput().value.trim();
  if (!name) return toast(`Enter ${what === 'outlet' ? 'an' : 'a'} ${what} name`);
  try {
    const { renamed } = await api(`${tab}/${id}`, { name });
    editing = null;
    await load();
    toast(renamed > 1 ? `Group renamed in all ${renamed} of its games` : `${what[0].toUpperCase()}${what.slice(1)} renamed`);
  } catch (err) { toast(err.message); }
}

$('#addOutletForm').onsubmit = async (e) => {
  e.preventDefault();
  const btn = e.submitter; btn.disabled = true;
  $('#outletErr').textContent = '';
  try {
    const name = $('#newOutlet').value.trim();
    await api('outlets', { name });
    $('#newOutlet').value = '';
    await load();
    toast(`Added "${name}"`);
  } catch (err) { $('#outletErr').textContent = err.message; }
  btn.disabled = false;
};

// Already logged in? Go straight to the dashboard.
load().catch(() => showLogin());
