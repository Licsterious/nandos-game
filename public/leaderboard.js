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
    const shared = sharedNames(groups, you);
    render(groups, shared);
    $('#yourRank').hidden = !you; // not there until the score is saved
    if (you) $('#yourRank').innerHTML = rowInner(you, you.rank, shared.has(nameKey(you)) ? '#' + you.id : '');
  } catch {
    if (mine === request) $('#boardNote').textContent = "Couldn't update the scores. Trying again soon…";
  }
}
// Regular check-in: retries after an error, and is a normal visit in the eyes of a host that sleeps when idle.
setInterval(refresh, 4 * 60e3);

// Flame-shaped bar: metal fill with a thin light line just inside the edge.
const BAR = 'M190 710L1000 709C982 722 984 742 996 760C1012 784 1029 806 1028 835C1026 872 995 899 945 899L115 899C122 897 127 893 127 886C127 862 87 850 87 817C87 802 92 791 96 786C99 797 107 805 118 807C106 765 128 711 190 710Z';
const bar = (n) => `<svg class="bar" viewBox="86 701 953 199" preserveAspectRatio="none" aria-hidden="true">
  <g clip-path="url(#bar-clip)" stroke-linejoin="round"><path d="${BAR}" fill="url(#metal-${n})"/>
    <path d="${BAR}" fill="none" stroke="${['#fff39a', '#eef1f4', '#fdc3a0'][n - 1]}" stroke-width="27"/>
    <path d="${BAR}" fill="none" stroke="url(#metal-${n})" stroke-width="20"/></g>
  <path d="M1038 702C1037 724 1020 730 1002 743C998 722 1012 712 1038 702Z" fill="${['#ffcb4d', '#a8adb5', '#f27327'][n - 1]}"/></svg>`;
const ROSETTE = `<svg class="rosette" viewBox="152 476 170 222" aria-hidden="true">
    <path fill="#ffee63" d="M192 622L190 662L181 683L207 676L227 696L233 673L244 638ZM248 638L258 668L274 692L285 667L312 669L303 642L291 618Z"/>
    <path fill="#ffcb12" d="M191 627Q219 640 233 673L244 635ZM250 638Q290 640 310 663L303 640L291 620Z"/>
    <path fill="#ffec3c" d="M318.7 562.0L318.2 565.0L316.9 568.0L315.0 570.8L313.0 573.5L311.4 576.1L310.4 578.8L310.1 581.6L310.5 584.7L311.1 587.9L311.6 591.3L311.5 594.5L310.6 597.4L308.9 600.0L306.4 602.0L303.5 603.8L300.5 605.3L297.9 607.0L295.9 608.9L294.4 611.4L293.4 614.3L292.5 617.5L291.5 620.7L290.0 623.6L287.9 625.9L285.3 627.4L282.1 628.2L278.8 628.5L275.4 628.6L272.4 629.0L269.7 629.8L267.3 631.4L265.1 633.6L262.9 636.1L260.6 638.5L258.0 640.5L255.2 641.7L252.1 641.9L248.9 641.2L245.8 640.0L242.7 638.7L239.8 637.7L237.0 637.3L234.2 637.7L231.3 638.7L228.2 640.0L225.1 641.2L221.9 641.9L218.8 641.7L216.0 640.5L213.4 638.5L211.1 636.1L208.9 633.6L206.7 631.4L204.3 629.8L201.6 629.0L198.6 628.6L195.2 628.5L191.9 628.2L188.7 627.4L186.1 625.9L184.0 623.6L182.5 620.7L181.5 617.5L180.6 614.3L179.6 611.4L178.1 608.9L176.1 607.0L173.5 605.3L170.5 603.8L167.6 602.0L165.1 600.0L163.4 597.4L162.5 594.5L162.4 591.3L162.9 587.9L163.5 584.7L163.9 581.6L163.6 578.8L162.6 576.1L161.0 573.5L159.0 570.8L157.1 568.0L155.8 565.0L155.3 562.0L155.8 559.0L157.1 556.0L159.0 553.2L161.0 550.5L162.6 547.9L163.6 545.2L163.9 542.4L163.5 539.3L162.9 536.1L162.4 532.7L162.5 529.5L163.4 526.6L165.1 524.0L167.6 522.0L170.5 520.2L173.5 518.7L176.1 517.0L178.1 515.1L179.6 512.6L180.6 509.7L181.5 506.5L182.5 503.3L184.0 500.4L186.1 498.1L188.7 496.6L191.9 495.8L195.2 495.5L198.5 495.4L201.6 495.0L204.3 494.2L206.7 492.6L208.9 490.4L211.1 487.9L213.4 485.5L216.0 483.5L218.8 482.3L221.9 482.1L225.1 482.8L228.2 484.0L231.3 485.3L234.2 486.3L237.0 486.7L239.8 486.3L242.7 485.3L245.8 484.0L248.9 482.8L252.1 482.1L255.2 482.3L258.0 483.5L260.6 485.5L262.9 487.9L265.1 490.4L267.3 492.6L269.7 494.2L272.4 495.0L275.4 495.4L278.8 495.5L282.1 495.8L285.3 496.6L287.9 498.1L290.0 500.4L291.5 503.3L292.5 506.5L293.4 509.7L294.4 512.6L295.9 515.1L297.9 517.0L300.5 518.7L303.5 520.2L306.4 521.9L308.9 524.0L310.6 526.6L311.5 529.5L311.6 532.7L311.1 536.1L310.5 539.3L310.1 542.4L310.4 545.2L311.4 547.9L313.0 550.5L315.0 553.2L316.9 556.0L318.2 559.0L318.7 562.0Z"/>
    <path fill="none" stroke="#fff9a8" stroke-width="5" stroke-linecap="round" d="M162 575Q158 562 166 550Q163 535 173 527Q176 511 190 508Q199 493 213 494Q222 484 231 485"/>
    <path fill="none" stroke="#ffcb12" stroke-width="3" stroke-linecap="round" d="M174 576A63 63 0 0 1 259 505"/>
    <path fill="none" stroke="#fff9a8" stroke-width="3" stroke-linecap="round" d="M299 555A63 63 0 0 1 214 624"/>
    <text x="238" y="595" text-anchor="middle">#1</text></svg>`;

const pos = (n) => `<span class="pos ${n > 99 ? 'n3' : n > 9 ? 'n2' : ''}">#${n}</span>`;
// The id is only shown to tell apart groups with the same name on this board.
const nameKey = (g) => g.name.trim().replace(/\s+/g, ' ').toLowerCase();
function sharedNames(groups, you) {
  const ids = new Map();
  for (const g of you ? [...groups, you] : groups) ids.set(nameKey(g), (ids.get(nameKey(g)) || new Set()).add(g.id));
  return new Set([...ids].filter(([, set]) => set.size > 1).map(([name]) => name));
}
function rowHtml(g, i, shared) {
  const n = i + 1;
  const name = `<span>${esc(g.name)}</span>`;
  const id = shared.has(nameKey(g)) ? `#${g.id}` : '';
  return n <= 3
    ? `<li data-id="${g.id}" class="top top-${n}">${bar(n)}${n === 1 ? ROSETTE : pos(n)}<span class="who ${g.name.length > 13 ? 'long' : ''}"><span class="gname">${name}</span><span class="pts">${id && id + ' · '}${fmt(g.score)}</span></span></li>`
    : `<li data-id="${g.id}" class="row ${n < 6 ? 'row-' + n : 'row-6'}">${rowInner(g, n, id)}</li>`;
}
const rowInner = (g, n, id) => `${pos(n)}<span class="who"><span class="gname"><span>${esc(g.name)}</span>${id && `<i>${id}</i>`}</span></span><span class="pts">${fmt(g.score)}</span>`;

function render(groups, shared) {
  const list = $('#boardList');
  const fresh = switched;
  if (switched) { list.innerHTML = ''; $('.board-body').scrollTop = 0; switched = false; }
  const before = new Map([...list.children].map((li) => [li.dataset.id, li.offsetTop]));
  list.innerHTML = groups.map((g, i) => rowHtml(g, i, shared)).join('');
  $('#boardEmpty').hidden = groups.length > 0;
  $('#spGreen').hidden = groups.length < 1;
  $('#spYellow').hidden = groups.length < 3;

  if (fresh) return revealBoard();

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

// After switching outlet: the new board fades in from top to bottom, ending with the group's own bar.
function revealBoard() {
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const fadeIn = (el, step) => el.animate(
    [{ opacity: 0, transform: still ? 'none' : 'translateY(-14px)' }, { opacity: 1, transform: 'none' }],
    { duration: 300, delay: step * 55, easing: 'ease-out', fill: 'backwards' });
  const rows = [...$('#boardList').children];
  rows.forEach((li, i) => fadeIn(li, Math.min(i, 9))); // rows further down are off screen
  fadeIn($('#spGreen'), 0);
  fadeIn($('#spYellow'), 2);
  fadeIn($('#boardEmpty'), 0);
  fadeIn($('#yourRank'), Math.min(rows.length, 9));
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
