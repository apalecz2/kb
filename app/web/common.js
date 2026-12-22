// Page chrome shared by every page: top bar, live job indicator, toasts, small helpers.
import { api, on } from './api.js';
import { dayOf, daysBetween } from '/core/util.js';

const NAV = [['quiz.html', 'Study'], ['dashboard.html', 'Progress'], ['library.html', 'Library']];
const MORE = [['activity.html', 'Activity'], ['settings.html', 'Settings']];
const link = ([href, label]) => `<a href="${href}">${label}</a>`;
const active = new Map(); // job id -> summary

export function topbar() {
  const el = document.createElement('header');
  el.className = 'topbar';
  el.innerHTML = `<a class="brand" href="quiz.html">Study KB</a>
    <nav aria-label="Main">${NAV.map(link).join('')}</nav>
    <span class="spacer"></span>
    <a class="jobs-pill limit-pill hidden" id="limit-pill" href="activity.html#usage"></a>
    <a class="jobs-pill hidden" id="jobs-pill" href="activity.html" title="Background work"></a>
    <details class="gear"><summary aria-label="Activity and settings" title="Activity and settings">⚙</summary><nav aria-label="More">${MORE.map(link).join('')}</nav></details>`;
  const gear = el.querySelector('.gear');
  document.addEventListener('click', e => { if (gear.open && (!gear.contains(e.target) || e.target.closest('a'))) gear.open = false; });
  gear.addEventListener('keydown', e => { if (e.key === 'Escape') { gear.open = false; gear.firstElementChild.focus(); } });
  document.body.prepend(el);
  const toasts = document.createElement('div');
  toasts.id = 'toasts';
  toasts.setAttribute('aria-live', 'polite');
  document.body.append(toasts);

  on('job', j => {
    if (['tutor', 'compose'].includes(j.kind)) return; // the card that asked shows it
    const was = active.get(j.id);
    if (j.status === 'queued' || j.status === 'running') active.set(j.id, j);
    else {
      active.delete(j.id);
      if (j.params?.attach) { renderPill(); return; } // the Study page shows these
      if (was || j.reason !== 'manual') notifyFinished(j);
    }
    renderPill();
  });
  on('usage', renderLimit);
  on('open', async () => {
    try { renderLimit(await api.usage()); } catch { /* optional */ }
    try { const { jobs } = await api.jobs(); active.clear(); for (const j of jobs) if (!['tutor', 'compose'].includes(j.kind) && (j.status === 'queued' || j.status === 'running')) active.set(j.id, j); renderPill(); }
    catch { /* offline; the stream retries */ }
  });
}

/** Mark the page being shown in the top bar. */
export function setCurrent(page) {
  document.querySelectorAll('.topbar nav a').forEach(a => (a.getAttribute('href') === page ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')));
}

/** Top-bar notice when Claude usage is near or over a limit. */
function renderLimit(u) {
  const pill = document.getElementById('limit-pill');
  if (!pill) return;
  const paused = u?.paused_until && Date.parse(u.paused_until) > Date.now();
  pill.classList.toggle('hidden', !paused && !u?.near_limit);
  pill.classList.toggle('bad', !!paused);
  pill.textContent = paused ? `⏸ Claude limit reached · resumes ${clock(u.paused_until)}` : 'Near a Claude usage limit';
  pill.title = paused ? 'Claude work is paused and will continue automatically when the limit resets.' : 'Automatic question top-ups are paused to leave room for grading.';
}

/** "3:40 PM", or "Thu 3:40 PM" when not today. */
export function clock(ts) {
  const d = new Date(ts), today = new Date().toDateString() === d.toDateString();
  return d.toLocaleString([], { ...(today ? {} : { weekday: 'short' }), hour: 'numeric', minute: '2-digit' });
}

function renderPill() {
  const pill = document.getElementById('jobs-pill');
  if (!pill) return;
  const list = [...active.values()];
  const running = list.find(j => j.status === 'running');
  pill.classList.toggle('hidden', !list.length);
  if (!list.length) return;
  const label = running ? (running.progress ?? running.title) : `${list.length} queued`;
  pill.innerHTML = `<span class="spinner" aria-hidden="true"></span>${escapeHtml(label)}${list.length > 1 ? ` <span class="muted">+${list.length - 1}</span>` : ''}`;
}

function notifyFinished(j) {
  if (j.status === 'cancelled' || (j.status === 'done' && ['review', 'generate'].includes(j.kind) && j.reason !== 'manual')) return;
  const ok = j.status === 'done';
  const link = j.result?.draft_id ? `library.html?draft=${encodeURIComponent(j.result.draft_id)}`
    : j.result?.source_id && j.kind !== 'ingest' ? `library.html?source=${encodeURIComponent(j.result.source_id)}` : `activity.html?job=${encodeURIComponent(j.id)}`;
  toast(`${ok ? '✓' : '✗'} ${escapeHtml(ok ? j.summary ?? j.title : `${j.title} failed: ${j.error ?? ''}`)} <a href="${link}">${j.result?.draft_id ? 'Review draft' : 'Details'}</a>`, ok ? 'good' : 'bad');
}

export function toast(html, kind = '') {
  const box = document.getElementById('toasts');
  if (!box) return;
  const t = document.createElement('div');
  t.className = `toast ${kind}`;
  t.innerHTML = `<div>${html}</div><button class="ghost small" aria-label="Dismiss">✕</button>`;
  t.querySelector('button').addEventListener('click', () => t.remove());
  box.append(t);
  setTimeout(() => t.remove(), kind === 'bad' ? 15000 : 8000);
}

/** Jobs currently queued or running, as last reported by the server. */
export const activeJobs = () => [...active.values()];

export function showFatal(e) {
  document.getElementById('app').innerHTML = `<div class="banner bad"><b>Something went wrong.</b> ${escapeHtml(e.message)}</div>`;
}

export function issuesBanner(errors) {
  if (!errors?.length) return '';
  return `<div class="banner warn"><details><summary>${errors.length} problem${errors.length > 1 ? 's' : ''} in the knowledge base. Affected questions or events are skipped. <a href="activity.html#validation">Details</a></summary>
    <ul>${errors.slice(0, 30).map(i => `<li>${escapeHtml(i)}</li>`).join('')}</ul></details></div>`;
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** "Tuesday" for a YYYY-MM-DD day, "yesterday" or "today" when close. */
export function dayName(day) {
  const d = new Date(day + 'T12:00:00');
  const diff = Math.round((new Date().setHours(12, 0, 0, 0) - d) / 86400e3);
  return diff === 0 ? 'today' : diff === 1 ? 'yesterday' : d.toLocaleDateString(undefined, { weekday: 'long' });
}

/** Banner for a streak at risk: a missed day that can still be repaired. */
export function streakRepairBanner(streak) {
  const r = streak?.repair;
  if (!r || !streak.current) return ''; // nothing to save
  const lastChance = dayName(r.deadline) === 'today';
  const more = r.more_today > 0 ? `Answer <b>${r.more_today} more</b> today` : 'Keep going';
  const when = lastChance ? ' Today is the last day to repair it.' : ` You can also make it up by the end of ${dayName(r.deadline)}.`;
  return `<div class="banner warn">🔧 You missed your streak target ${dayName(r.day)}. ${more} to repair it and keep your ${streak.current}-day streak.${when}
    ${streak.freezes ? ` If you don't, a streak freeze (${streak.freezes} left) covers it.` : ''}${r.pending_days > 1 ? ` (${r.pending_days} days need repairing.)` : ''}</div>`;
}

export const pct = x => (x == null ? '–' : `${Math.round(x * 100)}%`);
export const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

/** Link to a note anchor, e.g. notes/networking/dns.md#ttl */
export function noteHref(note) {
  const [path, anchor] = note.split('#');
  return `note.html?path=${encodeURIComponent(path)}${anchor ? '#' + anchor : ''}`;
}

export function timeAgo(ts) {
  const s = (Date.now() - Date.parse(ts)) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function localGet(key, fallback) {
  try { const v = localStorage.getItem(key); return v == null ? fallback : JSON.parse(v); } catch { return fallback; }
}
export function localSet(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* per-device convenience only */ }
}

/** Disable a button while an async action runs; show errors as a toast. */
export function action(button, fn) {
  button.addEventListener('click', async e => {
    e.preventDefault();
    if (button.disabled) return;
    button.disabled = true;
    try { await fn(e); }
    catch (err) { toast(`✗ ${escapeHtml(err.message)}${err.details ? `<ul class="small">${err.details.slice(0, 8).map(d => `<li>${escapeHtml(d)}</li>`).join('')}</ul>` : ''}`, 'bad'); }
    finally { if (button.isConnected) button.disabled = false; }
  });
}

/** "today", "yesterday", "3 days ago", or for future days "tomorrow", "in 4 days". */
export function relativeDay(ts, today) {
  if (!ts) return 'some time ago';
  const d = daysBetween(today, dayOf(ts));
  return d === 0 ? 'today' : d === -1 ? 'yesterday' : d === 1 ? 'tomorrow' : d < 0 ? `${-d} days ago` : `in ${d} days`;
}
