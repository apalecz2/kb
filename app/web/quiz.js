import { issuesBanner, escapeHtml as h, pct, plural, localGet, localSet, action, toast, activeJobs, streakRepairBanner, relativeDay } from './common.js';
import { api } from './api.js';
import { parseScope, formatScope, parseMix, MAX_FIXES, TYPES } from '/core/select.js';
import { attachInput, showAttachments } from './attach.js';
import { showFix, showRecall } from './fix.js';
import { clozeMatches, rubricOf, MISS, FULL } from '/core/grade.js';
import { renderMarkdown } from '/core/markdown.js';

const LAST_SEEN = 'kb.lastSeenReview';
const TYPE_LABEL = { mc: 'multiple choice', cloze: 'fill in', short: 'short answer', long: 'explain' };
// Why a question is in the session (core/select.js buildSession). Colours follow the chart palette order.
const REASONS = {
  due: { label: 'Due review', chip: 'due', color: 'var(--r-due)' },
  new: { label: 'New', chip: 'new', color: 'var(--r-new)' },
  followup: { label: 'Follow-up', chip: 'follow-up', color: 'var(--r-followup)' },
  ahead: { label: 'Review ahead', chip: 'ahead', color: 'var(--r-ahead)' },
  extra: { label: 'Extra', chip: 'extra', color: 'var(--r-extra)' },
};
const AWAY_DAYS = 7;
const RECENT_DAYS = [3, 7, 14, 30];
let kb, session = null, app;

const md = s => renderMarkdown(s ?? '').html;
const conceptTitle = id => kb.concepts.find(c => c.id === id)?.title ?? id;
const promptOf = q => (q.type === 'cloze' ? q.text : q.prompt);
const truncate = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

export async function mount(el, { on, onKbChange }) {
  app = el;
  // Back from another page mid-session: carry on, unless the address asks for a different quiz.
  if (session && !session.done && (!location.search || location.search === session.search)) {
    if (session.current?.saved) session.i++; // answered already; an unfinished fix is offered at the end
    kb = await api.kb();
    next();
  } else { session = null; await start(); }
  // Refresh the start screen when grading or generating finishes elsewhere.
  onKbChange(() => { if (!session) start({ keep: true }); else if (session.done) refreshSummary(); });
  let t = null;
  on('job', j => {
    if (!session && j.params?.attach) followAttachments();
    if (!session) { updateStatus(); if (j.kind === 'generate' && !['queued', 'running'].includes(j.status)) previewQuiz(); return; }
    // A failed review writes nothing, so refresh on job changes too, not only on file changes.
    if (session.done && j.kind === 'review' && !['queued', 'running'].includes(j.status)) { clearTimeout(t); t = setTimeout(refreshSummary, 400); }
  });
}

// ---------------------------------------------------------------- start screen

// The quiz on the start screen: { title, reason?, request?, scope, size, mix, filters }. filters as in
// core/select.js questionFits. The daily review unless the address or a request says otherwise.
let quiz = null, newestReview = null;
let attachments = null, waitingFor = null; // the ask form's attachments; the one sent from here, until its quiz is ready

const daily = () => ({ title: 'Daily review', scope: 'all', size: kb.config.session_size, mix: 'balanced', filters: {} });
const topicQuiz = t => ({ ...daily(), title: t, scope: `topic:${t}` });

function scopeTitle(scope) {
  const { kind, value } = parseScope(scope);
  return { all: 'Daily review', topic: value, concept: conceptTitle(value), source: sourceTitle(value), recent: `Added in the last ${value} days` }[kind];
}

async function start({ keep = false } = {}) {
  kb = await api.kb();
  if (keep && app.querySelector('#quiz')) { updateStatus(); return previewQuiz(); } // never redraw under someone typing
  const params = new URLSearchParams(location.search);
  quiz = { ...daily(), mix: parseMix(params.get('mix') ?? 'balanced') };
  if (params.get('scope')) { quiz.scope = formatScope(parseScope(params.get('scope'))); quiz.title = scopeTitle(quiz.scope); }
  const { reviews } = await api.reviews(localGet(LAST_SEEN, null));
  newestReview = reviews[0]?.ts;
  renderStart(reviews);
}

/** Topics studied most recently, for the shortcuts. */
function recentTopics(n = 4) {
  const last = {};
  for (const c of kb.concepts) {
    const s = kb.concept_state[c.id], ts = s?.last_review ?? s?.added ?? '';
    if (s && !s.archived && ts > (last[c.topic] ?? '')) last[c.topic] = ts;
  }
  return Object.keys(last).sort((a, b) => last[b].localeCompare(last[a])).slice(0, n);
}

function renderStart(reviews) {
  const away = kb.stats.streak.days_away >= AWAY_DAYS;
  const gaps = Object.values(kb.concept_state).filter(s => s.gap && !s.archived).length;
  app.innerHTML = `
    ${issuesBanner(kb.errors)}
    ${streakRepairBanner(kb.stats.streak)}
    ${reviews.length ? reviewedPanel(reviews) : ''}
    <form id="ask">
      <h1>${away ? 'Welcome back' : 'What do you want to study?'}</h1>
      ${away ? `<p>${plural(kb.config.session_size, 'question')} today; the rest will wait. It starts easy.</p>` : ''}
      <label class="visually-hidden" for="ask-text">What do you want to study?</label>
      <div class="ask-box"><textarea id="ask-text" rows="2" maxlength="2000" placeholder="Git interview prep, or attach something you just read"></textarea>
        <div id="attached" class="row hidden"></div>
        <input type="file" id="ask-file" multiple hidden accept=".pdf,.md,.markdown,.mdx,.txt,.text,.rst,.adoc,.html,.htm,.vtt,.srt">
        <div class="row"><button type="button" class="ghost" id="ask-attach" title="PDF, Markdown, text, web page or transcript. You can also drop files here or paste a link.">＋ Attach</button><span class="small muted" id="ask-status" role="status"></span><span class="spacer"></span><button type="submit" id="ask-go">Plan a quiz</button></div></div>
      <div class="row shortcuts">
        <button type="button" data-pick="daily">Daily review</button>
        ${gaps ? `<button type="button" data-pick="fix">Fix ${plural(gaps, 'gap')}</button>` : ''}
        <button type="button" data-pick="new">New material</button>
        ${recentTopics().map(t => `<button type="button" data-topic="${h(t)}">${h(t.split('/').at(-1).replace(/-/g, ' '))}</button>`).join('')}
      </div>
    </form>
    <div id="attachments"></div>
    ${kb.concepts.length ? '<section class="card" id="quiz"></section>' : '<div class="banner warn">Nothing to study yet. <a href="library.html">Add a source in the Library</a> to build notes and questions.</div>'}`;

  const text = app.querySelector('#ask-text');
  text.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); app.querySelector('#ask').requestSubmit(); } });
  app.querySelector('#ask').addEventListener('submit', e => { e.preventDefault(); ask(text.value.trim()); });
  attachments = attachInput(app.querySelector('#ask'));
  followAttachments();
  const pick = q => { quiz = q; renderQuiz(); };
  app.querySelector('[data-pick=daily]').addEventListener('click', () => pick(daily()));
  app.querySelector('[data-pick=new]').addEventListener('click', () => pick({ ...daily(), title: 'New material', mix: 'new' }));
  const fix = app.querySelector('[data-pick=fix]');
  if (fix) action(fix, () => beginSession({ ...daily(), title: 'Fix gaps', only_fixes: true }));
  app.querySelectorAll('[data-topic]').forEach(b => b.addEventListener('click', () => pick(topicQuiz(b.dataset.topic))));
  app.querySelector('#reviewed')?.addEventListener('toggle', () => markReviewsSeen(reviews[0]?.ts));
  renderQuiz();
}

/** A typed request: Claude picks what it covers, then the learner checks the card and starts. */
async function ask(request) {
  const go = app.querySelector('#ask-go'), status = app.querySelector('#ask-status');
  if (go.disabled) return;
  go.disabled = true;
  try {
    const sent = await attachments.send(request);
    if (sent) {
      waitingFor = sent;
      if (status.isConnected) { app.querySelector('#ask-text').value = ''; status.textContent = ''; followAttachments(); }
      return;
    }
    if (!request) return;
    status.innerHTML = '<span class="spinner inline"></span> Looking through your notes…';
    const { quiz: q } = await api.compose(request);
    if (!status.isConnected) return;
    status.textContent = '';
    if (!q.filters.concepts.length) { status.textContent = `${q.reason || 'Nothing in your notes matches that yet.'} Attach something on it to add it.`; return; }
    quiz = { ...q, scope: 'all', request };
    renderQuiz();
    app.querySelector('#go').focus();
  } catch (e) { status.textContent = e.message; } finally { go.disabled = false; }
}

/** Show what was attached lately, and put its quiz on the card when it is ready. */
async function followAttachments() {
  const box = app.querySelector('#attachments');
  if (!box) return;
  const onQuiz = async q => {
    if (!app.querySelector('#quiz')) return start(); // the first material ever: the page had no card yet
    kb = await api.kb();
    quiz = q ?? daily();
    renderQuiz();
  };
  if (await showAttachments(box, { onQuiz, size: kb.config.session_size, mine: waitingFor })) waitingFor = null;
}

const STYLE_LABEL = { interview: 'Interview: why, trade-offs, scenarios', learn: 'Learning: main ideas and recall' };

function coverOptions() {
  const opt = (v, text) => `<option value="${h(v)}">${h(text)}</option>`;
  return `${quiz.filters.concepts ? opt('named', `The ${plural(quiz.filters.concepts.length, 'concept')} picked for you`) : ''}
    ${opt('all', 'Everything')}${RECENT_DAYS.map(d => opt(`recent:${d}`, `Added in the last ${d} days`)).join('')}
    <optgroup label="Topics">${kb.topics.map(t => opt(`topic:${t}`, t)).join('')}</optgroup>
    <optgroup label="Sources">${kb.sources.filter(s => s.ingested).map(s => opt(`source:${s.id}`, s.title)).join('')}</optgroup>
    <optgroup label="One concept and its neighbours">${kb.concepts.map(c => opt(`concept:${c.id}`, c.title)).join('')}</optgroup>`;
}

function renderQuiz() {
  const box = app.querySelector('#quiz');
  if (!box) return;
  const f = quiz.filters;
  box.innerHTML = `<h2>${h(quiz.title)}</h2>
    ${quiz.reason ? `<p>${h(quiz.reason)}</p>` : ''}
    <div id="preview"></div>
    <div id="based-on"></div>
    <details class="fold" id="options"><summary>Options</summary><div class="form-grid">
      <label for="cover">Covers</label><select id="cover">${coverOptions()}</select>
      <label for="size">Questions</label><input id="size" type="number" min="1" max="200" value="${quiz.size}">
      <label for="style">Style</label><select id="style">${Object.entries(STYLE_LABEL).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select>
      <label for="mix">Mix</label><select id="mix"><option value="balanced">New and due</option><option value="new">New material first</option><option value="review">Only what I've seen before</option></select>
      <label for="difficulty">Level</label><select id="difficulty"><option value="">Matched to me</option><option value="1">Recall</option><option value="2">Applying it</option><option value="3">Connecting ideas</option></select>
      <span class="label">Types</span><div class="row" id="types" role="group" aria-label="Question types">${TYPES.map(t => `<label><input type="checkbox" value="${t}"${!f.types?.length || f.types.includes(t) ? ' checked' : ''}> ${TYPE_LABEL[t]}</label>`).join('')}</div>
    </div></details>
    <div class="row"><button class="primary" id="go" disabled>Start</button><span id="write"></span><span class="muted small" id="status"></span></div>`;
  const $ = id => box.querySelector(id);
  $('#cover').value = f.concepts ? 'named' : quiz.scope;
  $('#style').value = f.style ?? 'interview';
  $('#mix').value = quiz.mix;
  $('#difficulty').value = f.difficulty ?? '';
  $('#options').addEventListener('input', e => {
    if (e.target.id === 'cover') {
      if (e.target.value !== 'named') quiz = { ...quiz, title: scopeTitle(e.target.value), reason: null, request: null, scope: e.target.value, filters: { ...quiz.filters, concepts: undefined, sources: undefined } };
      renderQuiz();
      app.querySelector('#options').open = true;
      app.querySelector('#cover').focus();
      return;
    }
    const types = [...box.querySelectorAll('#types input:checked')].map(x => x.value);
    quiz = { ...quiz, size: Math.min(200, Math.max(1, Math.round(Number($('#size').value)) || kb.config.session_size)), mix: $('#mix').value,
      filters: { ...quiz.filters, style: $('#style').value, difficulty: Number($('#difficulty').value) || undefined, types: types.length === TYPES.length ? undefined : types } };
    previewQuiz();
  });
  action($('#go'), async () => {
    markReviewsSeen(newestReview);
    await beginSession(quiz);
  });
  updateStatus();
  previewQuiz();
}

let previewNo = 0;
async function previewQuiz() {
  const box = app.querySelector('#quiz'), mine = ++previewNo;
  if (!box) return;
  const none = quiz.filters.types?.length === 0 ? 'Choose at least one question type.' : quiz.filters.sources?.length === 0 ? 'Choose at least one source.' : null;
  const go = box.querySelector('#go');
  if (none) { go.disabled = true; box.querySelector('#write').innerHTML = ''; box.querySelector('#preview').innerHTML = `<p class="muted">${none}</p>`; return; }
  const p = await api.preview(quiz);
  if (mine !== previewNo || !box.isConnected) return; // a later change is already on its way
  renderPlan(p);
  renderSources(p);
  renderWrite(p);
  go.disabled = p.ready === 0 && !p.fixes;
}

/** Which documents the questions come from. Unticking one leaves its questions out. */
function renderSources(p) {
  const box = app.querySelector('#based-on'), ids = Object.keys(p.sources).sort((a, b) => p.sources[b] - p.sources[a]);
  const { kind, value } = parseScope(quiz.scope);
  if (kind === 'source' && !quiz.filters.concepts) { box.innerHTML = `<p class="small muted">Based on ${h(sourceTitle(value))}</p>`; return; }
  if (!ids.length) { box.innerHTML = ''; return; }
  if (box.contains(document.activeElement)) return; // ticking away: don't move the boxes
  const on = id => !quiz.filters.sources || quiz.filters.sources.includes(id);
  const list = `<div class="source-list">${ids.map(id => `<label><input type="checkbox" value="${h(id)}"${on(id) ? ' checked' : ''}> ${h(sourceTitle(id))} <span class="muted small">${plural(p.sources[id], 'question')}</span></label>`).join('')}</div>`;
  const wasOpen = box.querySelector('details')?.open;
  const n = ids.filter(on).length;
  box.innerHTML = ids.length > 4 ? `<details class="fold"${wasOpen ? ' open' : ''}><summary>Based on ${n === ids.length ? plural(n, 'source') : `${n} of ${ids.length} sources`}</summary>${list}</details>`
    : `<fieldset><legend class="section-label">Based on</legend>${list}</fieldset>`;
  box.querySelectorAll('input').forEach(i => i.addEventListener('change', () => {
    const ticked = [...box.querySelectorAll('input:checked')].map(x => x.value);
    quiz = { ...quiz, filters: { ...quiz.filters, sources: ticked.length === ids.length ? undefined : ticked } };
    previewQuiz();
  }));
}

const MAX_WRITE_CONCEPTS = 30; // beyond this a request is too broad to write a few good questions for
/** Offer to have the missing questions written before starting. */
function renderWrite(p) {
  const box = app.querySelector('#write'), missing = quiz.size - p.ready;
  if (activeJobs().some(j => j.kind === 'generate')) { box.innerHTML = '<span class="small muted"><span class="spinner inline"></span> Writing questions. Start now, or wait a few minutes.</span>'; return; }
  if (missing <= 0 || quiz.mix === 'review' || !p.concepts.length || p.concepts.length > MAX_WRITE_CONCEPTS) { box.innerHTML = ''; return; }
  box.innerHTML = `<button id="write-more">Write ${missing} more first</button>`;
  action(box.querySelector('#write-more'), async () => {
    const { concepts, ...f } = quiz.filters;
    const { kind, value } = parseScope(quiz.scope);
    await api.generate({ title: quiz.title, concepts: p.concepts, n: Math.min(50, missing), ...f, ...(kind === 'source' && !concepts ? { sources: [value] } : {}), ...(quiz.request ? { request: quiz.request } : {}) });
    toast('Writing questions. This takes a few minutes; the card updates when they are ready.');
    box.innerHTML = '<span class="small muted"><span class="spinner inline"></span> Writing questions. Start now, or wait a few minutes.</span>';
  });
}

// ---------------------------------------------------------------- session plan

const relDay = ts => relativeDay(ts, kb.stats.today);
const sourceTitle = id => kb.sources.find(s => s.id === id)?.title ?? id;

/** One line on why a concept is in the session. */
function whyText(it) {
  const d = it.detail ?? {};
  switch (it.reason) {
    case 'followup': return 'Follow-up on a point you missed in a long answer';
    case 'due': return `Due ${relDay(d.due) === 'today' ? 'today' : relDay(d.due)} · predicted recall ${pct(d.recall)}`;
    case 'new': return `New concept · added ${relDay(d.added)}${d.added_from?.length ? ` from ${d.added_from.slice(0, 2).map(sourceTitle).join(' + ')}` : ''}`;
    case 'ahead': return `Due ${relDay(d.due)} · recall ${pct(d.recall)} · filling the session`;
    case 'extra': return 'Second question on a concept already in this session';
    default: return '';
  }
}

const ORDER_TEXT = { recent: 'newest material first', oldest: 'oldest material first', random: 'in random order' };

function renderPlan(p) {
  const box = app.querySelector('#preview');
  const { counts: c, available: a } = p.plan;
  const total = p.items.length;
  const keys = ['due', 'new', 'followup', 'ahead', 'extra'].filter(k => c[k]);
  const lines = [];
  if (!p.concepts.length) {
    box.innerHTML = `<p class="small muted">${p.scope.startsWith('recent:') ? `Nothing was added in the last ${p.scope.slice(7)} days. Try a longer period.` : 'Nothing here yet.'}</p>`;
    return;
  }
  if (p.fixes) lines.push(`${plural(p.fixes, 'miss', 'misses')} to fix first, so you aren't quizzed on ${p.fixes === 1 ? 'it' : 'them'} again yet.`);
  if (p.plan.resting) lines.push('Concepts you just fixed are resting for a couple of days.');
  if (c.followup) lines.push(`${plural(c.followup, 'follow-up')} on points you missed in long answers.`);
  if (a.due || p.plan.due_short) {
    let t = `${c.due} of ${plural(a.due, 'due review')}, lowest predicted recall first.`;
    if (a.due > c.due) t += ' The rest stay due for next time.';
    if (p.plan.due_short) t += ` ${plural(p.plan.due_short, 'more due concept')} ${p.plan.due_short === 1 ? 'has' : 'have'} no question ready.`;
    lines.push(t);
  }
  if (p.mix === 'review') { if (a.new) lines.push(`New concepts are left out (${a.new} waiting).`); }
  else if (a.new) {
    let t = `${c.new} of ${plural(a.new, 'new concept')}, ${ORDER_TEXT[p.plan.new_order] ?? ''}.`;
    if (p.mix === 'balanced') {
      t += ` Up to ${pct(p.plan.new_share)} of a session is kept for new material`;
      t += p.plan.new_per_day ? `; ${p.plan.new_today} of ${p.plan.new_per_day} new concepts started today.` : '.';
      if (p.plan.new_left === 0) t += ' <b>Today\'s limit for new concepts is reached.</b> Choose “New material first” to keep going, or raise it in <a href="settings.html">Settings</a>.';
    }
    lines.push(t);
  } else if (p.mix !== 'review') lines.push('Nothing here is new to you.');
  if (c.ahead) lines.push(`${c.ahead} not due yet, filling space nothing else could: reviewing early adds little to memory.`);
  else if (!p.plan.review_ahead && total < p.size && a.ahead) lines.push(`Review ahead is off, so the session stops at ${total}.`);
  if (c.extra) lines.push(`${plural(c.extra, 'second question')} on concepts already in the session.`);

  const summary = [p.fixes && plural(p.fixes, 'fix', 'fixes'), c.due && `${c.due} due`, c.new && `${c.new} new`, c.followup && plural(c.followup, 'follow-up'), c.ahead + c.extra && `${c.ahead + c.extra} extra`].filter(Boolean);
  box.innerHTML = `<p>${summary.length ? `<b>${plural(total, 'question')}</b>${p.fixes || total ? ': ' : ''}${summary.join(', ')}.${p.items.some(i => i.warmup) ? ' Starts with a quick warm-up.' : ''}` : 'Nothing is ready to ask here.'}</p>
    <details class="small"><summary>Why these?</summary>${total ? `<div class="plan-bar" role="img" aria-label="${keys.map(k => `${c[k]} ${REASONS[k].label}`).join(', ')}">${keys.map(k =>
      `<div style="flex:${c[k]};background:${REASONS[k].color}" title="${c[k]} ${h(REASONS[k].label.toLowerCase())}"></div>`).join('')}</div>
    <div class="plan-legend small">${keys.map(k => `<span><i style="background:${REASONS[k].color}"></i>${h(REASONS[k].label)} <b>${c[k]}</b></span>`).join('')}</div>` : ''}
    <ul class="plan-why small">${lines.map(l => `<li>${l}</li>`).join('')}</ul>
    ${total ? `<div class="table-scroll"><table class="plain fit"><thead><tr><th>#</th><th>Concept</th><th>Why</th></tr></thead><tbody>
      ${p.items.map((it, i) => `<tr><td class="num muted">${i + 1}</td><td>${h(conceptTitle(it.concept_id))}<div class="muted">${h(it.topic)}</div></td>
        <td><span class="reason-dot" style="background:${REASONS[it.reason]?.color}"></span>${h(whyText(it))}</td></tr>`).join('')}
    </tbody></table></div>` : ''}</details>`;
}

function updateStatus() {
  const el = app.querySelector('#status');
  if (!el) return;
  const grading = activeJobs().some(j => j.kind === 'review') || kb.jobs.some(j => j.kind === 'review');
  const pending = kb.stats.totals.pending;
  if (!pending) { el.textContent = ''; return; }
  el.innerHTML = grading ? `<span class="spinner" style="display:inline-block;vertical-align:middle"></span> Claude is grading ${plural(pending, 'written answer')}…`
    : `${plural(pending, 'answer')} waiting for Claude. ${kb.automation.review.enabled ? 'Grading starts when a session ends.' : ''} <button class="ghost small" id="grade-now">Grade now</button>`;
  const b = el.querySelector('#grade-now');
  if (b) action(b, async () => { await api.review(); toast('Grading started. Results appear here when Claude is done.'); });
}

function markReviewsSeen(newest) {
  if (newest && newest > (localGet(LAST_SEEN, '') ?? '')) localSet(LAST_SEEN, newest);
}

/** Grades that arrived after the learner left: one line, opened on request. Misses come back as fixes. */
function reviewedPanel(reviews) {
  return `<details class="card" id="reviewed"><summary>Claude graded ${plural(reviews.length, 'answer')} since last time</summary>${reviews.map(reviewItem).join('')}</details>`;
}

function reviewItem(r) {
  const q = r.question;
  if (!q) return '';
  const hit = new Set(r.points_hit), half = new Set(r.points_partial ?? []), self = new Set(r.self_points ?? []);
  const mark = i => (hit.has(i) ? '✓' : half.has(i) ? '◐' : '✗');
  const disputing = activeJobs().some(j => j.kind === 'review' && j.params.attempt_ids?.includes(r.attempt_id));
  const notes = new Map((r.missed_notes ?? []).map(n => [n.index, n.note]));
  return `<div class="review-item ${r.differs ? 'differs' : ''}">
    <div class="row small"><span class="chip">${h(q.type)}</span>
      <span>You ${pct(r.self_score)} → Claude <b>${pct(r.score)}</b></span>
      ${r.differs ? '<span class="chip pending">differs</span>' : '<span class="chip good">agrees</span>'}
      ${r.dispute != null ? '<span class="chip">re-graded after your dispute</span>' : r.regrade ? '<span class="chip">re-graded</span>' : ''}
      ${r.rubric_issue ? '<span class="chip" title="' + h(r.rubric_issue) + '">rubric flagged for rewrite</span>' : ''}</div>
    <div style="margin:6px 0">${md(promptOf(q))}</div>
    ${r.response != null && r.response !== '' ? `<div class="section-label">Your answer</div><div class="your-answer small">${h(r.response)}</div>` : ''}
    <div class="section-label">Claude's feedback</div>
    <ul class="small" style="margin:0 0 6px;padding-left:0;list-style:none">
      ${r.rubric.map((kp, i) => `<li>${mark(i)} ${h(kp.point)}${half.has(i) ? ' <span class="muted">(partly)</span>' : ''}${self.has(i) !== (hit.has(i) || half.has(i)) ? ` <span class="chip pending">you: ${self.has(i) ? '✓' : '✗'}</span>` : ''}
        ${notes.has(i) ? `<div class="muted">${h(notes.get(i))}</div>` : ''}
        ${(r.follow_ups ?? []).filter(f => f.point === i).map(f => `<div class="small">→ Follow-up added: <i>${h(f.prompt)}</i></div>`).join('')}</li>`).join('')}
    </ul>
    ${r.comment ? `<p class="small explain">${h(r.comment)}</p>` : ''}
    ${r.score < 1 ? `<div class="dispute" data-attempt="${h(r.attempt_id)}">${disputing
      ? '<span class="small muted"><span class="spinner" style="display:inline-block;vertical-align:middle"></span> Re-grading…</span>'
      : '<button class="ghost small" data-dispute>Dispute this grade</button>'}</div>` : ''}
  </div>`;
}

/** "Dispute this grade": an optional note, then one fair re-grade by Claude. */
document.addEventListener('click', e => {
  const btn = e.target.closest('[data-dispute]');
  if (!btn) return;
  const box = btn.closest('.dispute');
  box.innerHTML = `<div class="flagbox" style="margin-top:6px">
    <label class="small" for="dn-${box.dataset.attempt}">What did the grader miss? (optional)</label>
    <input type="text" id="dn-${box.dataset.attempt}" style="width:100%;margin-top:4px" placeholder="e.g. &quot;my caveat is also valid&quot;, &quot;I said this in the second bullet&quot;">
    <div class="row" style="margin-top:8px"><span class="spacer"></span><button class="ghost small" data-cancel>Cancel</button><button class="primary small" data-send>Re-grade</button></div></div>`;
  box.querySelector('input').focus();
  box.querySelector('[data-cancel]').addEventListener('click', () => { box.innerHTML = '<button class="ghost small" data-dispute>Dispute this grade</button>'; });
  action(box.querySelector('[data-send]'), async () => {
    await api.dispute(box.dataset.attempt, box.querySelector('input').value.trim());
    box.innerHTML = '<span class="small muted"><span class="spinner" style="display:inline-block;vertical-align:middle"></span> Re-grading… the result replaces this one.</span>';
  });
});

// ---------------------------------------------------------------- session

async function beginSession(request) {
  const s = await api.startSession(request);
  // recalls: fixed points to bring back once, after a few more questions. putOff: not offered again today.
  session = { ...s, i: 0, results: [], done: false, search: location.search, startFixes: [...s.fixes], recalls: [], putOff: new Set(), endFixes: 0, fixed: 0 };
  next();
}

/** Questions between fixing a miss and recalling it. */
const RECALL_AFTER = 3;

/** What comes next: fixes left from earlier sessions, a recall that is due, a question, or the end. */
function next() {
  session.current = null;
  const step = show => { app.innerHTML = '<section class="card" id="qcard"></section>'; show(app.querySelector('#qcard')); scrollTo(0, 0); };
  if (session.startFixes.length) {
    const fix = session.startFixes.shift();
    return step(box => showFix(box, fix, { title: 'Fix this before the quiz', showQuestion: true, onDone: outcome => fixed(fix, outcome) }));
  }
  const over = session.i >= session.items.length;
  const r = session.recalls.findIndex(x => over || x.at <= session.i);
  if (r >= 0) return step(box => showRecall(box, session.recalls.splice(r, 1)[0].fix, { onDone: next }));
  if (over) return finish();
  renderQuestion();
}

function fixed(fix, outcome) {
  if (outcome === 'fixed') session.fixed++;
  if (outcome === 'fixed') session.recalls.push({ fix, at: session.i + RECALL_AFTER });
  next();
}

function renderQuestion() {
  const item = session.items[session.i];
  const q = item.question;
  const st = { q, item, response: null, confidence: null, shownAt: performance.now(), duration: 0, saved: false, flagged: false };
  session.current = st;

  app.innerHTML = `
    <div class="progress"><div style="width:${(session.i / session.items.length) * 100}%"></div></div>
    <section class="card" id="qcard">
      <div class="q-head">
        <span class="muted small">Question ${session.i + 1} of ${session.items.length}</span>
        <span class="chip">${h(item.topic)}</span>
        <span class="chip">${h(TYPE_LABEL[q.type])}</span>
        ${item.warmup ? '<span class="chip">warm-up</span>' : ''}
        <span class="chip" title="${h(whyText(item))}"><span class="reason-dot" style="background:${REASONS[item.reason]?.color}"></span>${h(REASONS[item.reason]?.chip ?? item.reason)}</span>
        <span class="spacer"></span>
        <button class="ghost small" id="know-btn" title="Archive this concept: stop asking about it">✓ I know this</button>
        <button class="ghost small" id="flag-btn" title="Report a wrong, ambiguous or badly written question">⚑ Flag</button>
        <button class="ghost small" id="end-btn">End session</button>
      </div>
      <div class="why small muted">Why this question: ${h(whyText(item))}</div>
      <div id="flagbox"></div>
      ${q.type === 'cloze' ? '' : `<div class="q-prompt">${md(q.prompt)}</div>`}
      <div id="answer"></div>
      <div class="confidence" id="confidence">
        <div class="section-label">How sure are you?</div>
        <div class="row">
          <button data-c="1" disabled>Guessing <span class="kbd">1</span></button>
          <button data-c="2" disabled>Fairly sure <span class="kbd">2</span></button>
          <button data-c="3" disabled>Certain <span class="kbd">3</span></button>
        </div>
      </div>
      <div id="reveal"></div>
    </section>`;

  const answer = app.querySelector('#answer');
  const confButtons = [...app.querySelectorAll('#confidence button')];
  const setReady = ok => confButtons.forEach(b => (b.disabled = !ok));

  if (q.type === 'mc') {
    answer.innerHTML = `<div class="options">${q.options.map((o, i) =>
      `<button class="option" data-i="${i}" aria-pressed="false"><span class="key">${'ABCDEF'[i]}</span><span>${h(o)}</span></button>`).join('')}</div>`;
    answer.querySelectorAll('.option').forEach(b => b.addEventListener('click', () => {
      if (st.confidence) return;
      answer.querySelectorAll('.option').forEach(x => x.setAttribute('aria-pressed', 'false'));
      b.setAttribute('aria-pressed', 'true');
      st.response = Number(b.dataset.i);
      setReady(true);
    }));
  } else if (q.type === 'cloze') {
    if (q.prompt && q.prompt !== 'Fill in the blank.') answer.innerHTML = `<div class="q-prompt">${md(q.prompt)}</div>`;
    const [before, after] = q.text.split('___');
    answer.insertAdjacentHTML('beforeend', `<div class="cloze">${h(before)}<input type="text" id="cloze-input" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="Blank">${h(after)}</div>`);
    const input = answer.querySelector('#cloze-input');
    input.addEventListener('input', () => { st.response = input.value; setReady(input.value.trim().length > 0); });
    input.addEventListener('keydown', e => { if (e.key === 'Enter' && input.value.trim()) confButtons[1].focus(); });
    input.focus();
  } else {
    answer.innerHTML = `<textarea id="text-input" rows="${q.type === 'long' ? 10 : 5}" placeholder="Write your answer before seeing anything else…"></textarea>
      <p class="muted small" style="margin-top:6px">${q.type === 'long' ? 'Bullet points are fine. Aim for the core idea, the reasoning, and how it connects to related ideas; points you miss come back as short follow-up questions, not this whole question.' : 'A few sentences or bullet points.'} <span class="kbd">⌘/Ctrl+Enter</span> to continue.</p>`;
    const ta = answer.querySelector('#text-input');
    ta.addEventListener('input', () => { st.response = ta.value; setReady(ta.value.trim().length > 0); });
    ta.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && ta.value.trim()) confButtons[1].focus(); });
    ta.focus();
  }

  confButtons.forEach(b => b.addEventListener('click', () => {
    if (st.confidence) return;
    st.confidence = Number(b.dataset.c);
    st.duration = Math.round(performance.now() - st.shownAt);
    confButtons.forEach(x => { x.disabled = true; if (x === b) x.classList.add('primary'); });
    answer.querySelectorAll('input, textarea').forEach(x => (x.readOnly = true));
    reveal(st);
  }));

  app.querySelector('#flag-btn').addEventListener('click', () => openFlag(st));
  action(app.querySelector('#know-btn'), async () => {
    const id = st.item.concept_id;
    await api.focus({ concept: id, archived: true });
    const b = app.querySelector('#know-btn');
    b.textContent = '✓ Archived';
    toast(`Archived “${h(conceptTitle(id))}”: it won't come up in sessions. <a href="#" id="undo-archive">Undo</a>`);
    document.getElementById('undo-archive')?.addEventListener('click', async e => {
      e.preventDefault();
      await api.focus({ concept: id, archived: false });
      toast(`“${h(conceptTitle(id))}” is back.`);
      b.textContent = '✓ I know this';
    });
  });
  app.querySelector('#end-btn').addEventListener('click', () => finish());
}

document.addEventListener('keydown', e => {
  if (!app.isConnected || !session?.current || ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
  const st = session.current;
  if (!st.confidence && st.q.type === 'mc') {
    const i = 'abcdef'.indexOf(e.key.toLowerCase());
    if (i >= 0 && i < st.q.options.length) app.querySelectorAll('.option')[i]?.click();
  }
  if (!st.confidence && ['1', '2', '3'].includes(e.key)) app.querySelector(`#confidence button[data-c="${e.key}"]`)?.click();
  if (e.key === 'Enter' && st.saved && document.activeElement?.tagName !== 'BUTTON') app.querySelector('#next-btn')?.click();
});

const nextLabel = () => `${session.i + 1 < session.items.length ? 'Next' : 'Finish'} <span class="kbd" style="color:inherit">↵</span>`;

function reveal(st) {
  const { q } = st;
  const box = app.querySelector('#reveal');
  const explanation = `<div class="section-label">Why</div><div class="explain">${md(q.explanation)}</div>`;
  const nextBtn = `<div class="row" style="margin-top:16px"><span class="spacer"></span><button class="primary" id="next-btn">${nextLabel()}</button></div>`;

  if (q.type === 'mc') {
    const ok = st.response === q.answer;
    app.querySelectorAll('.option').forEach((b, i) => {
      if (i === q.answer) b.classList.add('correct');
      else if (i === st.response) b.classList.add('wrong');
      b.disabled = true;
    });
    box.innerHTML = `<div class="verdict ${ok ? 'good' : 'bad'}">${ok ? '✓ Correct' : `✗ Not quite. The answer is ${'ABCDEF'[q.answer]}.`}</div>${explanation}${nextBtn}`;
    save(st, {});
  } else if (q.type === 'cloze') {
    const ok = clozeMatches(q, st.response);
    const accepted = `<p class="small muted">Accepted: ${q.accept.map(a => `<code>${h(a)}</code>`).join(', ')}</p>`;
    if (ok) {
      box.innerHTML = `<div class="verdict good">✓ Correct</div>${accepted}${explanation}${nextBtn}`;
      save(st, {});
    } else {
      box.innerHTML = `<div class="verdict bad">✗ Doesn't match. You wrote <code>${h(st.response)}</code>.</div>${accepted}${explanation}
        <div class="row" style="margin-top:16px"><button id="claim-btn">I was right, ask Claude</button><span class="spacer"></span>
        <button class="primary" id="accept-btn">Accept and continue</button></div>`;
      box.querySelector('#accept-btn').addEventListener('click', () => save(st, {}, true));
      box.querySelector('#claim-btn').addEventListener('click', () => save(st, { claim_correct: true }, true));
    }
  } else {
    const kps = q.key_points;
    box.innerHTML = `
      <div class="section-label">Tick the points your answer covered</div>
      <ul class="checklist">${kps.map((kp, i) => `<li><label><input type="checkbox" data-i="${i}"><span>${h(kp.point)}</span><span class="chip">${h(conceptTitle(kp.concept))}</span></label></li>`).join('')}</ul>
      <div class="section-label">Model answer</div>
      <div class="explain">${md(q.model_answer)}</div>
      ${explanation}
      <div class="row" style="margin-top:16px"><span class="muted small" id="self-score">0 of ${kps.length} points</span><span class="spacer"></span>
        <button class="primary" id="grade-btn">Save self-grade</button></div>`;
    const boxes = [...box.querySelectorAll('.checklist input')];
    boxes.forEach(b => b.addEventListener('change', () => {
      box.querySelector('#self-score').textContent = `${boxes.filter(x => x.checked).length} of ${kps.length} points`;
    }));
    box.querySelector('#grade-btn').addEventListener('click', () => {
      boxes.forEach(x => (x.disabled = true));
      save(st, { self_points: boxes.filter(x => x.checked).map(x => Number(x.dataset.i)) }, true);
    });
    boxes[0]?.focus();
  }
}

/** Save the attempt right away so quitting mid-session loses nothing. The server decides the auto grade. */
async function save(st, extra, rerender = false) {
  const box = app.querySelector('#reveal');
  box.querySelectorAll('button').forEach(b => (b.disabled = true));
  try {
    const { attempt, grade, fix } = await api.attempt({
      question_id: st.q.id, session_id: session.id, response: st.response,
      confidence: st.confidence, duration_ms: st.duration, ...extra,
    });
    st.saved = true;
    session.results.push({ q: st.q, item: st.item, attempt, grade });
    if (fix) {
      app.querySelector('#confidence').classList.add('hidden');
      const cover = app.querySelector('#answer');
      return showFix(box, fix, { title: st.item.reason === 'new' ? 'First look: not yet' : 'Not quite', cover, teach: !!st.item.warmup, onDone: outcome => { session.i++; fixed(fix, outcome); } });
    }
    if (rerender) {
      box.querySelectorAll('.row').forEach(r => r.remove());
      const msg = attempt.needs_review
        ? `<div class="verdict pending">Saved. Provisional ${pct(grade.score)}; Claude is grading it while you carry on.</div>`
        : `<div class="verdict bad">Saved as incorrect.</div>`;
      box.insertAdjacentHTML('beforeend', `${msg}<div class="row" style="margin-top:12px"><span class="spacer"></span><button class="primary" id="next-btn">${nextLabel()}</button></div>`);
    }
    const btn = box.querySelector('#next-btn');
    btn.disabled = false;
    btn.addEventListener('click', () => { session.i++; next(); });
    btn.focus();
  } catch (e) {
    // Next has no handler until a save succeeds, so offer a retry rather than a dead button.
    box.querySelector('#save-error')?.remove();
    box.insertAdjacentHTML('afterbegin', `<div class="banner bad" id="save-error">Could not save this attempt: ${h(e.message)}
      <button class="small" id="retry-save">Try again</button></div>`);
    box.querySelector('#retry-save').addEventListener('click', () => { box.querySelector('#save-error').remove(); save(st, extra, rerender); });
  }
}

function openFlag(st) {
  const box = app.querySelector('#flagbox');
  if (st.flagged) return;
  box.innerHTML = `<div class="flagbox">
    <div class="row"><label for="flag-reason">What's wrong?</label>
      <select id="flag-reason"><option value="wrong">The answer is wrong</option><option value="ambiguous">Ambiguous</option>
        <option value="badly-written">Badly written</option><option value="other">Other</option></select></div>
    <input type="text" id="flag-note" placeholder="Optional note for the rewrite" style="width:100%;margin-top:8px">
    <div class="row" style="margin-top:8px"><span class="spacer"></span><button class="ghost" id="flag-cancel">Cancel</button><button class="primary" id="flag-save">Flag question</button></div></div>`;
  box.querySelector('#flag-cancel').addEventListener('click', () => (box.innerHTML = ''));
  action(box.querySelector('#flag-save'), async () => {
    const note = box.querySelector('#flag-note').value.trim();
    await api.flag({ question_id: st.q.id, reason: box.querySelector('#flag-reason').value, ...(note ? { note } : {}) });
    st.flagged = true;
    box.innerHTML = `<p class="small muted">⚑ Flagged. It won't be asked again until it's rewritten${kb.automation.rewrite_flagged ? ', which happens automatically after this session' : ''}.</p>`;
    app.querySelector('#flag-btn').disabled = true;
  });
}

// ---------------------------------------------------------------- summary

async function finish() {
  session.current = null;
  session.done = true;
  if (session.results.length) {
    try { await api.endSession(session.id); } catch (e) { toast(`✗ ${h(e.message)}`, 'bad'); }
  }
  app.innerHTML = '';
  await refreshSummary();
}

async function refreshSummary() {
  if (!session?.done) return;
  const live = session.results.length || session.fixed ? await api.session(session.id) : { attempts: [], fixes: [], grading: false };
  if (!session?.done) return; // a new session started meanwhile
  renderSummary(live);
}

function renderSummary(live) {
  const byId = new Map(live.attempts.map(a => [a.id, a]));
  const rows = session.results.map(r => ({ ...r, live: byId.get(r.attempt.id) }));
  const scoreOf = r => r.live?.score ?? r.grade.score;
  const isPending = r => (r.live?.status ?? r.grade.status) === 'pending';
  const pending = rows.filter(isPending).length;
  const solid = rows.filter(r => scoreOf(r) >= FULL).length, missed = rows.filter(r => scoreOf(r) < MISS).length;
  const partly = rows.length - solid - missed;
  const reviewed = rows.filter(r => r.live?.review);
  if (!pending && reviewed.length) markReviewsSeen(reviewed.map(r => r.live.review.ts).sort().at(-1));

  if (!app.querySelector('#sum-head')) {
    app.innerHTML = `<section class="card" id="sum-head"></section><section class="card hidden" id="sum-fix"></section><section class="card hidden" id="sum-details"></section>
      <div class="row" style="margin-top:16px"><button id="again-btn">New session</button><a class="btn" href="dashboard.html">Progress</a></div>`;
    app.querySelector('#again-btn').addEventListener('click', () => { session = null; start(); });
  }
  const streak = live.streak ?? kb.stats.streak;
  app.querySelector('#sum-head').innerHTML = rows.length || session.fixed ? `
    <h1>${[!rows.length && `${plural(session.fixed, 'gap')} fixed`, solid && `${solid} solid`, partly && `${partly} partly there`, missed && `${missed} missed`].filter(Boolean).join(', ')}</h1>
    <p class="muted" style="margin:0">${streak.today_count >= streak.threshold ? `Streak day done: ${streak.today_count} today.` : `${streak.today_count} of ${streak.threshold} for today's streak. A fixed miss counts as an answer.`}</p>
    ${pending ? `<p class="small" style="margin:8px 0 0">${live.grading
      ? `<span class="spinner" style="display:inline-block;vertical-align:middle"></span> Claude is still grading ${plural(pending, 'answer')}.`
      : `${plural(pending, 'answer')} waiting for Claude. <button class="small" id="grade-now">Grade now</button>`}</p>` : ''}`
    : '<h1>No questions answered</h1>';
  const g = app.querySelector('#grade-now');
  if (g) action(g, async () => { await api.review(); await refreshSummary(); });

  // One fix at a time. Never replace a card the learner is working in.
  const slot = app.querySelector('#sum-fix');
  if (!slot.querySelector('.fix')) {
    const left = (live.fixes ?? []).filter(f => !session.putOff.has(f.attempt_id));
    const shown = Math.min(left.length, MAX_FIXES - session.endFixes);
    slot.classList.toggle('hidden', shown <= 0);
    if (shown > 0) {
      const fix = left[0];
      showFix(slot, fix, {
        title: shown > 1 ? `Fix this first, then ${shown - 1} more` : 'One to fix', showQuestion: true,
        onDone: () => { session.endFixes++; session.putOff.add(fix.attempt_id); slot.innerHTML = ''; refreshSummary(); },
      });
    }
  }

  const details = app.querySelector('#sum-details');
  if (details.querySelector('.dispute input')) return; // a dispute is being written
  const open = new Set([...details.querySelectorAll('details[open]')].map(d => d.dataset.id));
  details.classList.toggle('hidden', !rows.length);
  details.innerHTML = `<h2>Details</h2>${rows.map(r => `<details class="fold" data-id="${h(r.attempt.id)}"${open.has(r.attempt.id) ? ' open' : ''}>
    <summary>${h(truncate(promptOf(r.q), 90))}${isPending(r) ? '<span class="chip pending">grading</span>'
      : scoreOf(r) >= FULL ? '<span class="chip good">✓</span>' : `<span class="chip ${scoreOf(r) < MISS ? 'bad' : 'pending'}">${pct(scoreOf(r))}</span>`}</summary>
    ${r.live?.review ? reviewItem(r.live.review) : `<div class="review-item small">${r.q.type === 'mc' ? `<p><b>${h(r.q.options[r.q.answer])}</b></p>` : r.q.type === 'cloze' ? `<p><b>${h(r.q.accept[0])}</b></p>` : ''}${md(r.q.explanation)}</div>`}</details>`).join('')}`;
}
