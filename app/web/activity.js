// Activity: background jobs (live), their logs, and knowledge base validation.
import { pageHead, banner, plural, topicName, escapeHtml as h, timeAgo, action, toast, clock } from './common.js';
import { api } from './api.js';

const STATUS = { queued: ['', 'Queued'], running: ['pending', 'Running'], done: ['good', 'Done'], failed: ['bad', 'Failed'], cancelled: ['', 'Cancelled'] };
/** Job titles and summaries name topics and sources by id; show them the way the other pages do. */
const readable = text => String(text ?? '').replace(/^Ingest /, 'Read ').replace(/^Generate /, 'Write ')
  .replace(/[a-z0-9][a-z0-9/-]*[a-z0-9]/g, t => (t.includes('/') && kb.topics.includes(t) ? topicName(t) : t.includes('-') ? kb.sources.find(s => s.id === t)?.title ?? t : t));
const SHOWN = 15; // jobs listed before "Show all"
let all = false;
let app, kb, selected = null; // selected: the job whose details are open

const dur = j => {
  if (!j.started) return '';
  const s = Math.round(((j.finished ? Date.parse(j.finished) : Date.now()) - Date.parse(j.started)) / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
};

async function renderJobs() {
  const { jobs } = await api.jobs();
  const total = jobs.reduce((a, j) => a + (j.cost_usd ?? 0), 0);
  const focused = document.activeElement?.closest?.('.jobs tr')?.dataset.id;
  const [detail] = jobs.some(j => j.id === selected) ? await Promise.all([detailHtml()]) : [];
  app.querySelector('#jobs').innerHTML = jobs.length ? `<div class="table-scroll"><table class="plain rows jobs"><thead><tr><th>What</th><th>Status</th><th class="num opt">Took</th><th class="num opt">When</th></tr></thead><tbody>
    ${jobs.slice(0, all ? undefined : Math.max(SHOWN, jobs.findIndex(j => j.id === selected) + 1)).map(j => { const open = j.id === selected; return `<tr data-id="${h(j.id)}"><td><button class="link" aria-expanded="${open}">${h(readable(j.title))}</button><div class="sub">${h(readable(j.progress ?? (j.status === 'failed' ? j.error : j.summary) ?? ''))}</div></td>
      <td class="nowrap"><span class="chip ${STATUS[j.status][0]}">${j.status === 'running' ? '<span class="spinner"></span>' : ''}${STATUS[j.status][1]}</span></td>
      <td class="num opt">${dur(j)}</td><td class="num muted opt">${timeAgo(j.created)}</td></tr>${open && detail ? `<tr class="detail"><td colspan="4"><div class="panel">${detail}</div></td></tr>` : ''}`; }).join('')}
  </tbody></table></div>${jobs.length > SHOWN && !all ? `<div class="row mt"><button class="small" id="show-all">Show all ${jobs.length}</button></div>` : ''}<p class="small muted flush mt">Together these used $${total.toFixed(2)} of Claude in total, at API prices.</p>`
    : '<p class="empty">Nothing yet. Work Claude does in the background shows up here.</p>';
  if (focused) app.querySelector(`.jobs tr[data-id="${CSS.escape(focused)}"] button`)?.focus();
  app.querySelectorAll('.jobs tr[data-id] button').forEach(b => b.addEventListener('click', () => {
    const { id } = b.closest('tr').dataset;
    selected = selected === id ? null : id;
    renderJobs();
  }));
  app.querySelector('#show-all')?.addEventListener('click', () => { all = true; renderJobs(); });
  const cancel = app.querySelector('#cancel');
  if (cancel) action(cancel, async () => { await api.cancel(selected); toast('Cancelling…'); });
  const log = app.querySelector('.jobs .log');
  if (log) log.scrollTop = log.scrollHeight;
}

async function detailHtml() {
  let job;
  try { ({ job } = await api.job(selected)); } catch { return '<p class="empty">The details of this one are no longer kept.</p>'; }
  const link = job.result?.draft_id ? `<a class="btn small" href="library.html?draft=${encodeURIComponent(job.result.draft_id)}">Open the notes</a>`
    : job.result?.source_id ? `<a class="btn small" href="library.html?source=${encodeURIComponent(job.result.source_id)}">Open the source</a>` : '';
  const live = ['queued', 'running'].includes(job.status);
  return `<p class="small muted">Started ${h(new Date(job.created).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }))}${job.reason && job.reason !== 'manual' ? `, automatically (${h(job.reason)})` : ''}${job.cost_usd != null ? ` · $${job.cost_usd.toFixed(2)}` : ''}</p>
    ${link || live ? `<div class="row">${link}${live ? '<button class="small" id="cancel">Cancel</button>' : ''}</div>` : ''}
    ${job.log.length ? `<pre class="log">${h(job.log.join('\n'))}</pre>` : '<p class="empty small">No log was kept.</p>'}`;
}

const LIMIT = {
  allowed: ['good', 'Within limit'], allowed_warning: ['pending', 'Near the limit'], rejected: ['bad', 'Limit reached'],
  reset: ['', 'Reset since last check'], unknown: ['', 'Unknown'],
};
const KIND_NAMES = { review: 'Grading', generate: 'Writing questions', ingest: 'Reading sources', study: 'Reading attachments', plan: 'Splitting sources', tutor: 'Tutoring', compose: 'Planning quizzes' };
const tokensText = n => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));

async function renderUsage() {
  const box = app.querySelector('#usage-body');
  const u = await api.usage();
  const paused = u.paused_until && Date.parse(u.paused_until) > Date.now();
  const split = w => Object.entries(w.by_kind).map(([k, v]) => `${KIND_NAMES[k] ?? k}: ${v.jobs} jobs, ${tokensText(v.tokens)} tokens, $${v.cost_usd.toFixed(2)}`).join('\n');
  box.innerHTML = `
    ${paused ? banner('bad', `Paused until <b>${h(clock(u.paused_until))}</b>, when your limit resets. Everything queued continues then; nothing is lost.`)
      : u.near_limit ? banner('warn', 'Near a usage limit. Claude stops writing extra questions until it resets, to leave room for grading.') : ''}
    <div class="grid2">
      <div><h3>Your plan's limits</h3>
        ${u.limits.length ? `<table class="plain small"><thead><tr><th>Window</th><th>Status</th><th class="num">Resets</th></tr></thead><tbody>
          ${u.limits.map(l => `<tr><td>${h(l.label)}</td><td><span class="chip ${LIMIT[l.status]?.[0] ?? ''}">${h(LIMIT[l.status]?.[1] ?? l.status)}</span>${l.utilization != null ? ` ${Math.round(l.utilization * 100)}% used` : ''}${l.using_overage ? ' <span class="chip pending">using extra usage</span>' : ''}</td>
            <td class="num">${l.resets_at ? h(clock(l.resets_at)) : '–'}</td></tr>`).join('')}</tbody></table>
          <p class="small muted flush mt">As of ${h(timeAgo(u.limits.map(l => l.updated).sort().at(-1)))}. For exact percentages, run <code>/usage</code> in Claude Code.</p>`
          : '<p class="empty small">Shown after the first time Claude is used.</p>'}
      </div>
      <div><h3>This app's usage</h3>
        <table class="plain small"><thead><tr><th>Period</th><th class="num">Jobs</th><th class="num">Tokens</th><th class="num">At API prices</th></tr></thead><tbody>
          ${u.app.map(w => `<tr title="${h(split(w))}"><td>${h(w.label)}</td><td class="num">${w.jobs}</td><td class="num">${tokensText(w.tokens)}</td><td class="num">$${w.cost_usd.toFixed(2)}</td></tr>`).join('')}
        </tbody></table>
        <p class="small muted flush mt">On a subscription this is a guide to how much you use, not a bill. Hover a row for the split by task.</p>
      </div>
    </div>`;
}

async function renderValidation() {
  const box = app.querySelector('#validation-body');
  box.innerHTML = '<p class="muted small">Checking…</p>';
  const { errors, warnings } = await api.validate();
  box.innerHTML = `<p class="${errors.length ? '' : 'muted'} small">${errors.length ? `<b>${plural(errors.length, 'error')}.</b> The questions and answers affected are skipped until this is fixed.` : 'No errors.'} ${warnings.length ? `${plural(warnings.length, 'warning')}.` : ''}</p>
    ${errors.length ? `<ul class="small">${errors.map(e => `<li>${h(e)}</li>`).join('')}</ul>` : ''}
    ${warnings.length ? `<details class="fold"><summary>Warnings</summary><ul class="small">${warnings.map(e => `<li>${h(e)}</li>`).join('')}</ul></details>` : ''}`;
}

export async function mount(el, { on }) {
  app = el;
  selected = new URLSearchParams(location.search).get('job');
  kb = await api.kb();
  app.innerHTML = `${pageHead('Activity', 'What Claude has been doing in the background.', '<button class="ghost" id="regrade" title="Grade your written answers from the last 7 days again">Re-grade last 7 days</button><button id="grade">Grade waiting answers</button>')}
    <section class="card" id="jobs"></section>
    <section class="card" id="usage"><h2 class="card-head">Claude usage</h2><div id="usage-body"></div></section>
    <section class="card" id="validation"><div class="card-head"><div><h2>Health check</h2><p>Checks that notes, concepts and questions all fit together.</p></div><button class="small" id="recheck">Check again</button></div>
      <div id="validation-body"></div></section>`;
  action(app.querySelector('#grade'), async () => { const r = await api.review(); toast(r.job ? 'Grading started.' : h(r.message)); });
  action(app.querySelector('#recheck'), renderValidation);
  action(app.querySelector('#regrade'), async () => {
    if (!confirm('Grade every written answer from the last 7 days again? The new grades replace the old ones.')) return;
    await api.regrade(7);
    toast('Re-grading. New grades update your schedule.');
  });
  await Promise.all([renderJobs(), renderValidation(), renderUsage()]);
  let t = null;
  on('job', j => { clearTimeout(t); t = setTimeout(() => { renderJobs(); if (['done', 'failed'].includes(j.status)) renderUsage(); }, 250); });
  on('usage', () => renderUsage());
}
