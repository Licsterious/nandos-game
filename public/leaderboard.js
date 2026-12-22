'use strict';
// Live leaderboard: pick an outlet (or all) and dates, then watch groups move as competitive games finish.
// The choice is kept in the address (?outlet=all, ?outlet=3&dates=7, ?outlet=3&from=2026-12-01&to=2026-12-24), so a refresh or shared link opens the board directly.

const $ = (q) => document.querySelector(q);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => Number(n).toFixed(2) + 's';

// Opened from the game's results (in a frame there): shows that group's own place at the bottom, and the button goes back to the results.
const myGroup = window.parent !== window ? new URLSearchParams(location.search).get('group') : null;

let outlets = [];
let current = null;  // 'all', an outlet id as text, or null on the outlet picker
let live = null;     // EventSource
let request = 0;     // only the newest answer is drawn

function show(name) {
  document.body.dataset.screen = name;
  document.querySelectorAll('.screen').forEach((el) => { el.hidden = el.dataset.screen !== name; });
}
async function api(path) {
  const r = await fetch(path, { cache: 'no-store' });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'Something went wrong');
  return j;
}

// ---------- dates ----------
// 'all', '1' (today), 'week' (since Monday), '7', '30' (last N days, today included) or 'custom' (From/To, either may be left empty).
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const midnight = (day, plus = 0) => { const d = new Date(day + 'T00:00'); d.setDate(d.getDate() + plus); return d; };

function customDates() {
  const from = $('#from').value, to = $('#to').value;
  return from && to && from > to ? [to, from] : [from, to]; // picked backwards: just swap
}
// Days to show for 'week' (Monday = 1 ... Sunday = 7) and the "last N days" choices, today included.
const daysBack = (kind, now = new Date()) => (kind === 'week' ? now.getDay() || 7 : Number(kind));
// Worked out on every refresh, so "Today" and "This week" move on by themselves after midnight.
function dateQuery() {
  const kind = $('#dates').value;
  if (kind === 'all') return '';
  const [from, to] = kind === 'custom' ? customDates() : [ymd(midnight(ymd(new Date()), 1 - daysBack(kind))), ''];
  return (from ? '&since=' + midnight(from).toISOString() : '') + (to ? '&until=' + midnight(to, 1).toISOString() : '');
}
function dateAddress() {
  const kind = $('#dates').value;
  if (kind !== 'custom') return kind === 'all' ? '' : '&dates=' + kind;
  const [from, to] = customDates();
  return (from ? '&from=' + from : '') + (to ? '&to=' + to : '');
}
function showRange() {
  const custom = $('#dates').value === 'custom';
  $('#dateRange').hidden = !custom;
  if (custom && !$('#from').value && !$('#to').value) $('#from').value = $('#to').value = ymd(new Date());
}
$('#dates').onchange = showRange;

// ---------- outlet picker ----------
async function loadOutlets() {
  try {
    ({ outlets } = await api('/api/outlets'));
    $('#outlet').innerHTML = '<option value="" disabled selected>Choose an outlet</option><option value="all">All outlets</option>' +
      outlets.map((o) => `<option value="${o.id}">${esc(o.name)}</option>`).join('');
  } catch (err) {
    $('#outlet').innerHTML = '<option value="" disabled selected>Couldn\'t load outlets</option>';
    $('#pickErr').textContent = err.message;
  }
}
$('#pickForm').onsubmit = (e) => { e.preventDefault(); openBoard($('#outlet').value); };
$('#boardBack').onclick = () => {
  if (myGroup) return window.parent.postMessage('hall:close', location.origin);
  if (live) live.close();
  live = null; current = null; request++;
  history.replaceState(null, '', '/leaderboard');
  show('pick');
};

// The button hides when nobody touches the page; a tap anywhere (or any key) brings it back.
const BUTTON_MS = 5000;
let hideTimer = null;
function wakeButton() {
  clearTimeout(hideTimer);
  $('#boardBack').classList.remove('away');
  if (current && !myGroup) hideTimer = setTimeout(() => $('#boardBack').classList.add('away'), BUTTON_MS);
}
document.addEventListener('pointerdown', wakeButton);
document.addEventListener('keydown', wakeButton);

// ---------- leaderboard ----------
function openBoard(outlet) {
  current = outlet;
  if (!myGroup) history.replaceState(null, '', `/leaderboard?outlet=${encodeURIComponent(outlet)}${dateAddress()}`);
  $('#outlet').value = outlet;
  $('#boardOutlet').textContent = outlet === 'all' ? 'All outlets' : outlets.find((o) => String(o.id) === outlet)?.name || '';
  $('#boardEmpty').innerHTML = $('#dates').value === 'custom' ? 'No scores<br>for these dates.' : 'No scores yet.<br>Be the first!';
  $('#boardNote').textContent = '';
  $('#boardList').innerHTML = '';
  $('#boardEmpty').hidden = $('#spGreen').hidden = $('#spYellow').hidden = true;
  show('board');
  wakeButton();
  refresh();                                     // don't wait for the live connection to show scores
  live = new EventSource('/api/leaderboard/stream');
  live.onopen = refresh;                         // first connection, and catches up after a dropped one
  live.addEventListener('changed', refresh);
  live.onerror = () => { $('#boardNote').textContent = 'Reconnecting…'; };
}
// In the game, players can only switch between their own outlet and all outlets.
let switched = false; // the next drawing shows a different board, so rows shouldn't slide
function setSwitch() {
  for (const b of $('#outletSwitch').children) b.setAttribute('aria-pressed', b.dataset.outlet === current);
}
$('#outletSwitch').onclick = (e) => {
  const outlet = e.target.closest('button')?.dataset.outlet;
  if (!outlet || outlet === current) return;
  current = outlet;
  switched = true;
  setSwitch();
  refresh();
};
async function refresh() {
  if (!current) return;
  const mine = ++request;
  try {
    const { groups, you } = await api(`/api/leaderboard?outlet=${encodeURIComponent(current)}${dateQuery()}${myGroup ? '&group=' + encodeURIComponent(myGroup) : ''}`);
    if (mine !== request) return;
    $('#boardNote').textContent = '';
    render(groups);
    $('#yourRank').hidden = !you; // not there until the score is saved
    if (you) $('#yourRank').innerHTML = `<span class="pos">${you.rank}</span><span class="who"><span class="gname"><span>${esc(you.name)}</span><i>#${you.id}</i></span></span><span class="pts">${fmt(you.score)}</span>`;
  } catch {
    if (mine === request) $('#boardNote').textContent = "Couldn't update the scores. Trying again soon…";
  }
}
// Regular check-in: retries after an error, and is a normal visit in the eyes of a host that sleeps when idle.
setInterval(refresh, 4 * 60e3);

const FLAME = `<svg class="bar" viewBox="86 701 953 199" preserveAspectRatio="none" fill="currentColor" aria-hidden="true">
  <path d="M190 710L1000 709C982 722 984 742 996 760C1012 784 1029 806 1028 835C1026 872 995 899 945 899L115 899C122 897 127 893 127 886C127 862 87 850 87 817C87 802 92 791 96 786C99 797 107 805 118 807C106 765 128 711 190 710Z"/>
  <path d="M1038 702C1037 724 1020 730 1002 743C998 722 1012 712 1038 702Z"/></svg>`;

function rowHtml(g, i) {
  const n = i + 1;
  const pos = `<span class="pos">${n}</span>`;
  const name = `<span>${esc(g.name)}</span>`;
  return n <= 3
    ? `<li data-id="${g.id}" class="top top-${n}">${FLAME}${pos}<span class="who ${g.name.length > 13 ? 'long' : ''}"><span class="gname">${name}</span><span class="pts">#${g.id} · ${fmt(g.score)}</span></span></li>`
    : `<li data-id="${g.id}" class="row ${n === 4 ? 'row-4' : 'row-5'}">${pos}<span class="who"><span class="gname">${name}<i>#${g.id}</i></span></span><span class="pts">${fmt(g.score)}</span></li>`;
}

function render(groups) {
  const list = $('#boardList');
  if (switched) { list.innerHTML = ''; $('.board-body').scrollTop = 0; switched = false; }
  const before = new Map([...list.children].map((li) => [li.dataset.id, li.offsetTop]));
  list.innerHTML = groups.map(rowHtml).join('');
  $('#boardEmpty').hidden = groups.length > 0;
  $('#spGreen').hidden = groups.length < 1;
  $('#spYellow').hidden = groups.length < 3;

  // Slide each group from its old place to its new one; new groups fade in.
  if (!before.size || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  for (const li of list.children) {
    const from = before.get(li.dataset.id);
    if (from === undefined) li.animate([{ opacity: 0, transform: 'scale(.8)' }, { opacity: 1, transform: 'none' }], { duration: 600, easing: 'ease-out' });
    else if (from !== li.offsetTop) {
      const zIndex = from > li.offsetTop ? 1 : 0; // climbing groups pass in front
      li.animate([{ zIndex, transform: `translateY(${from - li.offsetTop}px)` }, { zIndex, transform: 'none' }], { duration: 700, easing: 'cubic-bezier(.3,1.2,.5,1)' });
    }
  }
}

// ---------- start ----------
(async () => {
  show('pick');
  await loadOutlets();
  const params = new URLSearchParams(location.search);
  const want = params.get('outlet');
  const day = (key) => (/^\d{4}-\d\d-\d\d$/.test(params.get(key)) ? params.get(key) : '');
  if (['1', 'week', '7', '30'].includes(params.get('dates'))) $('#dates').value = params.get('dates');
  else {
    $('#from').value = day('from'); $('#to').value = day('to'); // an impossible date is left empty
    $('#dates').value = $('#from').value || $('#to').value ? 'custom' : 'all';
  }
  showRange();
  if (myGroup) {
    document.body.classList.add('in-game');
    $('#boardBack').textContent = 'Back to results';
  }
  if (myGroup || want === 'all' || outlets.some((o) => String(o.id) === want)) openBoard(want);
  if (myGroup) {
    $('#boardOutlet').hidden = true; // the switch shows it instead
    $('#switchMine').dataset.outlet = want;
    $('#switchMine').textContent = $('#boardOutlet').textContent || 'Your outlet';
    $('#outletSwitch').hidden = false;
    setSwitch();
  }
})();
