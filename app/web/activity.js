// Activity: background jobs (live), their logs, and knowledge base validation.
import { topbar, boot, escapeHtml as h, timeAgo, action, toast } from './common.js';
import { api, on } from './api.js';

topbar('activity.html');
const KIND = { review: 'Grade', generate: 'Generate', ingest: 'Ingest', plan: 'Plan', acquire: 'Add source' };
const CHIP = { queued: '', running: 'pending', done: 'good', failed: 'bad', cancelled: '' };
let app, selected = new URLSearchParams(location.search).get('job');

const dur = j => {
  if (!j.started) return '';
  const s = Math.round(((j.finished ? Date.parse(j.finished) : Date.now()) - Date.parse(j.started)) / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
};

async function renderJobs() {
  const { jobs } = await api.jobs();
  if (!selected && jobs[0]) selected = jobs[0].id;
  const total = jobs.reduce((a, j) => a + (j.cost_usd ?? 0), 0);
  app.querySelector('#jobs').innerHTML = jobs.length ? `<table class="plain jobs"><thead><tr><th>Job</th><th>Status</th><th class="num">Took</th><th class="num">Cost</th><th class="num">When</th></tr></thead><tbody>
    ${jobs.map(j => `<tr data-id="${h(j.id)}" aria-selected="${j.id === selected}"><td><b>${h(KIND[j.kind] ?? j.kind)}</b> ${h(j.title)}<div class="small muted">${h(j.progress ?? j.summary ?? j.error ?? '')}${j.reason && j.reason !== 'manual' ? ` · automatic (${h(j.reason)})` : ''}</div></td>
      <td class="status"><span class="chip ${CHIP[j.status]}">${j.status === 'running' ? '<span class="spinner" style="display:inline-block;vertical-align:-1px"></span> ' : ''}${h(j.status)}</span></td>
      <td class="num small">${dur(j)}</td><td class="num small">${j.cost_usd != null ? `$${j.cost_usd.toFixed(2)}` : ''}</td><td class="num small muted">${timeAgo(j.created)}</td></tr>`).join('')}
  </tbody></table><p class="small muted" style="margin-top:8px">Claude usage of the jobs listed: $${total.toFixed(2)}, as reported by the CLI (on a subscription this is usage, not a bill).</p>`
    : '<p class="muted">No jobs yet. Grading, generating and ingesting show up here.</p>';
  app.querySelectorAll('.jobs tr[data-id]').forEach(tr => tr.addEventListener('click', () => {
    selected = tr.dataset.id;
    history.replaceState(null, '', `?job=${selected}`);
    renderJobs();
  }));
  await renderDetail();
}

async function renderDetail() {
  const box = app.querySelector('#detail');
  if (!selected) { box.innerHTML = '<p class="muted">Select a job.</p>'; return; }
  let job;
  try { ({ job } = await api.job(selected)); } catch { box.innerHTML = '<p class="muted">That job is no longer kept.</p>'; return; }
  const link = job.result?.draft_id ? `<a class="btn primary small" href="library.html?draft=${encodeURIComponent(job.result.draft_id)}">Review draft</a>`
    : job.result?.source_id ? `<a class="btn small" href="library.html?source=${encodeURIComponent(job.result.source_id)}">Open source</a>` : '';
  box.innerHTML = `<h2>${h(job.title)}</h2>
    <p class="small muted">${h(job.status)}${job.reason ? ` · ${h(job.reason)}` : ''} · created ${h(job.created.slice(0, 19).replace('T', ' '))}${job.cost_usd != null ? ` · $${job.cost_usd.toFixed(3)}` : ''}</p>
    ${job.error ? `<div class="banner bad small">${h(job.error)}</div>` : ''}
    ${job.summary ? `<p>${h(job.summary)}</p>` : ''}
    <div class="row" style="margin-bottom:10px">${link}${['queued', 'running'].includes(job.status) ? '<button class="small" id="cancel">Cancel</button>' : ''}</div>
    <pre class="log">${h(job.log.join('\n') || 'No log yet.')}</pre>`;
  const c = box.querySelector('#cancel');
  if (c) action(c, async () => { await api.cancel(job.id); toast('Cancelling…'); });
  const log = box.querySelector('.log');
  log.scrollTop = log.scrollHeight;
}

async function renderValidation() {
  const box = app.querySelector('#validation-body');
  box.innerHTML = '<p class="muted small">Checking…</p>';
  const { errors, warnings } = await api.validate();
  box.innerHTML = `<p class="${errors.length ? '' : 'muted'} small">${errors.length ? `<b>${errors.length} error(s).</b> Invalid questions and events are skipped until fixed.` : '✓ No errors.'} ${warnings.length} warning(s).</p>
    ${errors.length ? `<ul class="small">${errors.map(e => `<li>${h(e)}</li>`).join('')}</ul>` : ''}
    ${warnings.length ? `<details><summary class="small muted" style="cursor:pointer">Warnings</summary><ul class="small">${warnings.map(e => `<li>${h(e)}</li>`).join('')}</ul></details>` : ''}`;
}

boot(async el => {
  app = el;
  app.innerHTML = `<div class="split">
      <section class="card"><div class="row"><h1 style="margin:0">Activity</h1><span class="spacer"></span><button class="small" id="grade">Grade pending answers</button></div>
        <p class="muted small">Background work runs one Claude call at a time; downloads run alongside.</p><div id="jobs"></div></section>
      <section class="card" id="detail"></section>
    </div>
    <section class="card" id="validation" style="margin-top:16px"><div class="row"><h2 style="margin:0">Validation</h2><span class="spacer"></span><button class="small" id="recheck">Re-check</button></div>
      <p class="muted small">The same checks as <code>npm run validate</code>: schemas, concept and source references, note anchors.</p><div id="validation-body"></div></section>`;
  action(app.querySelector('#grade'), async () => { const r = await api.review(); toast(r.job ? 'Grading started.' : h(r.message)); });
  action(app.querySelector('#recheck'), renderValidation);
  await Promise.all([renderJobs(), renderValidation()]);
  let t = null;
  on('job', () => { clearTimeout(t); t = setTimeout(renderJobs, 250); });
});
