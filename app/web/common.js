// Page chrome shared by every page: top bar, live job indicator, toasts, small helpers.
import { api, on } from './api.js';
import { dayOf, daysBetween } from '/core/util.js';

// 24x24 line icons, drawn in the text colour. Decorative: the words beside them carry the meaning.
const ICONS = {
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  half: '<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor"/>',
  alert: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.5v.01"/>',
  flag: '<path d="M6 21V4h11l-2 4 2 4H6"/>',
  clip: '<path d="m20 11.5-8 8a5 5 0 0 1-7-7l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7L9.7 17.2a1.7 1.7 0 0 1-2.4-2.4l7.5-7.5"/>',
  pause: '<path d="M9 5v14M15 5v14"/>',
  back: '<path d="M19 12H5M11 6l-6 6 6 6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  more: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  activity: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
  settings: '<path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="3"/><circle cx="8" cy="17" r="3"/>',
};
export const icon = name => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

const NAV = [['quiz.html', 'Study'], ['dashboard.html', 'Progress'], ['library.html', 'Library']];
const MORE = [['activity.html', `${icon('activity')}Activity`], ['settings.html', `${icon('settings')}Settings`]];
const link = ([href, label]) => `<a href="${href}">${label}</a>`;
const active = new Map(); // job id -> summary

export function topbar() {
  const el = document.createElement('header');
  el.className = 'topbar';
  el.innerHTML = `<a class="brand" href="quiz.html" aria-label="Study KB"><img src="icon.svg" alt=""><span>Study KB</span></a>
    <nav aria-label="Main">${NAV.map(link).join('')}</nav>
    <span class="spacer"></span>
    <a class="jobs-pill limit-pill hidden" id="limit-pill" href="activity.html#usage"></a>
    <a class="jobs-pill hidden" id="jobs-pill" href="activity.html" title="Background work"></a>
    <details class="menu"><summary aria-label="Activity and settings" title="Activity and settings">${icon('more')}</summary><nav aria-label="More">${MORE.map(link).join('')}</nav></details>`;
  const menu = el.querySelector('.menu');
  document.addEventListener('click', e => { if (menu.open && (!menu.contains(e.target) || e.target.closest('a'))) menu.open = false; });
  menu.addEventListener('keydown', e => { if (e.key === 'Escape') { menu.open = false; menu.firstElementChild.focus(); } });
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
  pill.innerHTML = `${icon(paused ? 'pause' : 'alert')}<span>${paused ? `Claude limit reached, resumes ${escapeHtml(clock(u.paused_until))}` : 'Near a Claude usage limit'}</span>`;
  pill.setAttribute('aria-label', pill.textContent);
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
  pill.innerHTML = `<span class="spinner" aria-hidden="true"></span><span>${escapeHtml(label)}${list.length > 1 ? ` +${list.length - 1}` : ''}</span>`;
  pill.setAttribute('aria-label', `Background work: ${label}`);
}

function notifyFinished(j) {
  if (j.status === 'cancelled' || (j.status === 'done' && ['review', 'generate'].includes(j.kind) && j.reason !== 'manual')) return;
  const ok = j.status === 'done';
  const link = j.result?.draft_id ? `library.html?draft=${encodeURIComponent(j.result.draft_id)}`
    : j.result?.source_id && j.kind !== 'ingest' ? `library.html?source=${encodeURIComponent(j.result.source_id)}` : `activity.html?job=${encodeURIComponent(j.id)}`;
  toast(`${escapeHtml(ok ? j.summary ?? j.title : `${j.title} failed: ${j.error ?? ''}`)} <a href="${link}">${j.result?.draft_id ? 'Review draft' : 'Details'}</a>`, ok ? 'good' : 'bad');
}

export function toast(html, kind = '') {
  const box = document.getElementById('toasts');
  if (!box) return;
  const t = document.createElement('div');
  t.className = `toast ${kind}`;
  t.innerHTML = `${icon(kind === 'bad' ? 'alert' : 'check')}<div>${html}</div><button class="ghost small" aria-label="Dismiss">${icon('x')}</button>`;
  t.querySelector('button').addEventListener('click', () => t.remove());
  box.append(t);
  setTimeout(() => t.remove(), kind === 'bad' ? 15000 : 8000);
}

/** Jobs currently queued or running, as last reported by the server. */
export const activeJobs = () => [...active.values()];

export const banner = (kind, html) => `<div class="banner ${kind}">${icon('alert')}<div>${html}</div></div>`;

/** The top of every page: what it is, one line about it, its main actions, a way back. All HTML. */
export const pageHead = (title, sub = '', actions = '', back = '') =>
  `<header class="page-head"><div>${back}<h1>${title}</h1>${sub ? `<p>${sub}</p>` : ''}</div>${actions ? `<div class="actions">${actions}</div>` : ''}</header>`;
export const backLink = (href, label) => `<a class="back" href="${href}">${icon('back')}${escapeHtml(label)}</a>`;

const ACRONYMS = new Set(['dns', 'sql', 'tls', 'ssh', 'http', 'html', 'css', 'api', 'gcp', 'aws', 'tcp', 'udp', 'it', 'ai', 'ci', 'php']);
const NAMES = { devops: 'DevOps' };
const readable = s => { if (NAMES[s]) return NAMES[s]; const t = s.split('-').map(w => (ACRONYMS.has(w) ? w.toUpperCase() : w)).join(' '); return t[0].toUpperCase() + t.slice(1); };
/** "tools/git" as a learner reads it: "Git". shortcut: unusual acronyms show as words; add them above. */
export const topicName = topic => (topic.includes('/') ? topic.split('/').slice(1) : [topic]).map(readable).join(', ');
/** The broad field a topic belongs to: "Tools", or '' for a topic without one. */
export const topicArea = topic => (topic.includes('/') ? readable(topic.split('/')[0]) : '');

export function showFatal(e) {
  document.getElementById('app').innerHTML = banner('bad', `<b>Something went wrong.</b> ${escapeHtml(e.message)}`);
}

export function issuesBanner(errors) {
  if (!errors?.length) return '';
  return banner('warn', `<details><summary>${plural(errors.length, 'problem')} in your notes or questions. Affected questions are skipped. <a href="activity.html#validation">See all</a></summary>
    <ul>${errors.slice(0, 30).map(i => `<li>${escapeHtml(i)}</li>`).join('')}</ul></details>`);
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Escaped text with `code` shown as code: answer options and key points are one line, not markdown. */
export const withCode = s => escapeHtml(s).replace(/`([^`]+)`/g, '<code>$1</code>');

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
  return banner('warn', `${more} to keep your ${streak.current}-day streak: you missed ${dayName(r.day)}.${when}${streak.freezes ? ` If you don't, a streak freeze (${streak.freezes} left) covers it.` : ''}${r.pending_days > 1 ? ` (${r.pending_days} days need repairing.)` : ''}`);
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
    catch (err) { toast(`${escapeHtml(err.message)}${err.details ? `<ul class="small">${err.details.slice(0, 8).map(d => `<li>${escapeHtml(d)}</li>`).join('')}</ul>` : ''}`, 'bad'); }
    finally { if (button.isConnected) button.disabled = false; }
  });
}

/** "today", "yesterday", "3 days ago", or for future days "tomorrow", "in 4 days". */
export function relativeDay(ts, today) {
  if (!ts) return 'some time ago';
  const d = daysBetween(today, dayOf(ts));
  return d === 0 ? 'today' : d === -1 ? 'yesterday' : d === 1 ? 'tomorrow' : d < 0 ? `${-d} days ago` : `in ${d} days`;
}
