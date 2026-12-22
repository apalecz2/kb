import { topbar, boot, issuesBanner, escapeHtml as h, pct, plural, localGet, localSet, action, toast, activeJobs, streakRepairBanner } from './common.js';
import { api, on, onKbChange } from './api.js';
import { parseScope, formatScope, parseMix, MAX_FIXES } from '/core/select.js';
import { dayOf, daysBetween } from '/core/util.js';
import { showFix, showRecall } from './fix.js';
import { clozeMatches, rubricOf, MISS, FULL } from '/core/grade.js';
import { renderMarkdown } from '/core/markdown.js';

topbar('quiz.html');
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
const MIX_HELP = {
  balanced: 'Keeps a share of the session for new concepts, within a daily limit; due reviews and follow-ups fill the rest.',
  new: 'Every new concept in scope comes first, then reviews. The daily limit for new concepts doesn\'t apply.',
  review: 'Only follow-ups and due reviews (and review ahead, if on). No new concepts.',
};
const AWAY_DAYS = 7;
const RECENT_DAYS = [3, 7, 14, 30];
let kb, session = null, app;

const md = s => renderMarkdown(s ?? '').html;
const conceptTitle = id => kb.concepts.find(c => c.id === id)?.title ?? id;
const promptOf = q => (q.type === 'cloze' ? q.text : q.prompt);
const truncate = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

boot(async el => {
  app = el;
  await start();
  // Refresh the start screen when grading or generating finishes elsewhere.
  onKbChange(() => { if (!session) start({ keepScope: true }); else if (session.done) refreshSummary(); });
  let t = null;
  on('job', j => {
    if (!session) return updateStatus();
    // A failed review writes nothing, so refresh on job changes too, not only on file changes.
    if (session.done && j.kind === 'review' && !['queued', 'running'].includes(j.status)) { clearTimeout(t); t = setTimeout(refreshSummary, 400); }
  });
});

// ---------------------------------------------------------------- start screen

async function start({ keepScope = false } = {}) {
  kb = await api.kb();
  const params = new URLSearchParams(location.search);
  const scope = keepScope && app.querySelector('#scope-kind') ? currentScope() : parseScope(params.get('scope') ?? localGet('kb.scope', 'all'));
  const mix = keepScope && app.querySelector('#mix') ? app.querySelector('#mix').value : parseMix(params.get('mix') ?? localGet('kb.mix', 'balanced'));
  const lastSeen = localGet(LAST_SEEN, null);
  const { reviews } = await api.reviews(lastSeen);
  renderStart(scope, reviews, mix);
}

function currentScope() {
  const kind = app.querySelector('#scope-kind').value;
  if (kind === 'all') return { kind: 'all' };
  return { kind, value: app.querySelector(`#scope-${kind}`).value };
}

function renderStart(scope, reviews, mix = 'balanced') {
  const topics = kb.topics;
  const sources = kb.sources.filter(s => s.ingested);
  app.innerHTML = `
    ${issuesBanner(kb.errors)}
    ${streakRepairBanner(kb.stats.streak)}
    ${reviews.length ? reviewedPanel(reviews) : ''}
    ${kb.concepts.length ? '' : `<div class="banner warn">No concepts yet. <a href="library.html">Add a source in the Library</a> to build notes and questions.</div>`}
    <section class="card">
      ${kb.stats.streak.days_away >= AWAY_DAYS ? `<h1>Welcome back</h1><p>${plural(kb.config.session_size, 'question')} today; the rest will wait. It starts easy.</p>` : '<h1>Start a quiz</h1>'}
      <div class="form-grid">
        <label for="scope-kind">Scope</label>
        <select id="scope-kind">
          <option value="all">All topics</option>
          <option value="topic">One topic</option>
          <option value="concept">One concept + related</option>
          ${sources.length ? '<option value="source">One source</option>' : ''}
          <option value="recent">Recently added</option>
        </select>
        <label for="scope-topic" class="for-topic">Topic</label>
        <select id="scope-topic" class="for-topic">${topics.map(t => `<option>${h(t)}</option>`).join('')}</select>
        <label for="scope-concept" class="for-concept">Concept</label>
        <select id="scope-concept" class="for-concept">${topics.map(t => `<optgroup label="${h(t)}">${
          kb.concepts.filter(c => c.topic === t).map(c => `<option value="${h(c.id)}">${h(c.title)}</option>`).join('')}</optgroup>`).join('')}</select>
        <label for="scope-source" class="for-source">Source</label>
        <select id="scope-source" class="for-source">${sources.map(s => `<option value="${h(s.id)}">${h(s.title)}</option>`).join('')}</select>
        <label for="scope-recent" class="for-recent">Added in the last</label>
        <select id="scope-recent" class="for-recent">${RECENT_DAYS.map(d => `<option value="${d}"${d === 7 ? ' selected' : ''}>${d} days</option>`).join('')}</select>
        <label for="mix">Mix</label>
        <div><select id="mix">
          <option value="balanced">Balanced: new and due</option>
          <option value="new">New material first</option>
          <option value="review">Reviews only</option>
        </select><div class="small muted" id="mix-help" style="margin-top:4px"></div></div>
        <label for="size">Questions</label>
        <input id="size" type="number" min="1" max="200" value="${kb.config.session_size}" style="width:90px">
      </div>
      <div id="preview" style="margin:14px 0"></div>
      <div id="shortage"></div>
      <div class="row"><button class="primary" id="go">Start</button><span class="muted small" id="status"></span></div>
    </section>
    ${recentCard()}
    ${kb.stats.streak.days_away >= AWAY_DAYS ? '' : `<section class="card">
      <h2>Due by topic</h2>
      ${dueTable()}</section>`}`;

  const kind = app.querySelector('#scope-kind'), size = app.querySelector('#size'), mixSel = app.querySelector('#mix');
  mixSel.value = parseMix(mix);
  kind.value = [...kind.options].some(o => o.value === scope.kind) ? scope.kind : 'all';
  if (scope.value) {
    const sel = app.querySelector(`#scope-${scope.kind}`);
    if (sel && [...sel.options].some(o => o.value === scope.value)) sel.value = scope.value;
  }
  let timer = null;
  const update = () => {
    app.querySelector('#mix-help').textContent = MIX_HELP[mixSel.value];
    for (const k of ['topic', 'concept', 'source', 'recent']) app.querySelectorAll(`.for-${k}`).forEach(e => e.classList.toggle('hidden', kind.value !== k));
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const n = Number(size.value) || kb.config.session_size;
      const p = await api.preview(formatScope(currentScope()), n, mixSel.value);
      renderPlan(p);
      app.querySelector('#go').disabled = p.ready === 0 && !p.fixes;
      renderShortage(p.short_topics, n - p.ready);
    }, 120);
  };
  app.querySelectorAll('select, input').forEach(e => e.addEventListener('input', update));
  update();
  updateStatus();
  action(app.querySelector('#go'), async () => {
    const sc = currentScope();
    localSet('kb.scope', formatScope(sc));
    localSet('kb.mix', mixSel.value);
    history.replaceState(null, '', `?scope=${encodeURIComponent(formatScope(sc))}&mix=${mixSel.value}`);
    markReviewsSeen(reviews[0]?.ts);
    await beginSession(sc, Number(size.value) || kb.config.session_size, mixSel.value);
  });
  app.querySelector('#reviewed')?.addEventListener('toggle', () => markReviewsSeen(reviews[0]?.ts));
}

// ---------------------------------------------------------------- session plan

const today = () => kb.stats.today;
/** "today", "yesterday", "3 days ago", or for future days "tomorrow", "in 4 days". */
function relDay(ts) {
  if (!ts) return 'some time ago';
  const d = daysBetween(today(), dayOf(ts));
  return d === 0 ? 'today' : d === -1 ? 'yesterday' : d === 1 ? 'tomorrow' : d < 0 ? `${-d} days ago` : `in ${d} days`;
}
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
  if (!p.concepts) {
    box.innerHTML = `<p class="small muted">${p.scope.startsWith('recent:') ? `Nothing was added in the last ${p.scope.slice(7)} days. Try a longer period.` : 'No concepts in scope.'}</p>`;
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
  } else if (p.mix !== 'review') lines.push('No new concepts in scope.');
  if (c.ahead) lines.push(`${c.ahead} not due yet, filling space nothing else could: reviewing early adds little to memory.`);
  else if (!p.plan.review_ahead && total < p.size && a.ahead) lines.push(`Review ahead is off, so the session stops at ${total}.`);
  if (c.extra) lines.push(`${plural(c.extra, 'second question')} on concepts already in the session.`);

  const summary = [p.fixes && plural(p.fixes, 'fix', 'fixes'), c.due && `${c.due} due`, c.new && `${c.new} new`, c.followup && plural(c.followup, 'follow-up'), c.ahead + c.extra && `${c.ahead + c.extra} extra`].filter(Boolean);
  box.innerHTML = `<p>${summary.length ? `<b>${summary.join(', ')}</b>.${p.items.some(i => i.warmup) ? ' Starts with a quick warm-up.' : ''}` : 'Nothing is ready to ask here.'}</p>
    <details class="small"><summary>Why these?</summary>${total ? `<div class="plan-bar" role="img" aria-label="${keys.map(k => `${c[k]} ${REASONS[k].label}`).join(', ')}">${keys.map(k =>
      `<div style="flex:${c[k]};background:${REASONS[k].color}" title="${c[k]} ${h(REASONS[k].label.toLowerCase())}"></div>`).join('')}</div>
    <div class="plan-legend small">${keys.map(k => `<span><i style="background:${REASONS[k].color}"></i>${h(REASONS[k].label)} <b>${c[k]}</b></span>`).join('')}</div>` : ''}
    <ul class="plan-why small">${lines.map(l => `<li>${l}</li>`).join('')}</ul>
    ${total ? `<div class="table-scroll"><table class="plain fit"><thead><tr><th>#</th><th>Concept</th><th>Why</th></tr></thead><tbody>
      ${p.items.map((it, i) => `<tr><td class="num muted">${i + 1}</td><td>${h(conceptTitle(it.concept_id))}<div class="muted">${h(it.topic)}</div></td>
        <td><span class="reason-dot" style="background:${REASONS[it.reason]?.color}"></span>${h(whyText(it))}</td></tr>`).join('')}
    </tbody></table></div>` : ''}</details>`;
}

/** New material by ingest over the last 30 days, with how much of it you've started. */
function recentCard() {
  const groups = new Map();
  for (const c of kb.concepts) {
    const s = kb.concept_state[c.id];
    if (!s?.added || s.archived || daysBetween(today(), dayOf(s.added)) < -30) continue;
    // One row per ingest: the same sources in any order (each source keeps its own copy of the record).
    const from = [...(s.added_from ?? [])].sort();
    const key = from.join('+');
    const g = groups.get(key) ?? groups.set(key, { source: s.added_from?.[0] ?? '', added: s.added, from, n: 0, new: 0, learning: 0, mastered: 0 }).get(key);
    g.n++; g[s.mastery]++;
    if (s.added > g.added) g.added = s.added;
  }
  const rows = [...groups.values()].sort((a, b) => b.added.localeCompare(a.added));
  if (!rows.length) return '';
  return `<section class="card"><h2>Recently added</h2>
    <p class="desc small muted">Concepts from sources ingested in the last 30 days, and how many you've started.</p>
    <div class="table-scroll"><table class="plain fit"><thead><tr><th>Source</th><th>Added</th><th class="num">Not started</th><th class="num">Learning</th><th class="num">Mastered</th><th></th></tr></thead><tbody>
    ${rows.map(g => `<tr><td>${h(g.from.map(sourceTitle).join(' + ') || 'Hand-written')}</td><td class="nowrap small">${h(relDay(g.added))}</td>
      <td class="num">${g.new ? `<b>${g.new}</b>` : 0}</td><td class="num">${g.learning}</td><td class="num">${g.mastered}</td>
      <td class="num">${g.new && g.source ? `<a href="?scope=${encodeURIComponent('source:' + g.source)}&mix=new">learn</a>` : ''}</td></tr>`).join('')}
    </tbody></table></div></section>`;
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

function renderShortage(topics, missing) {
  const box = app.querySelector('#shortage');
  if (missing <= 0 || !topics.length) { box.innerHTML = ''; return; }
  const generating = new Set(activeJobs().filter(j => j.kind === 'generate').map(j => j.params.topic));
  box.innerHTML = `<div class="banner warn small">${missing} short of a full session: not enough unseen questions in
    ${topics.map(t => `<b>${h(t)}</b>`).join(', ')}.
    <div class="row" style="margin-top:8px">${topics.map(t => `<button class="small" data-gen="${h(t)}" ${generating.has(t) ? 'disabled' : ''}>${generating.has(t) ? 'Generating…' : `Generate ${kb.config.generate.default_n} for ${h(t)}`}</button>`).join('')}</div></div>`;
  box.querySelectorAll('[data-gen]').forEach(b => action(b, async () => {
    await api.generate({ topic: b.dataset.gen });
    b.textContent = 'Generating…';
    toast(`Writing questions for ${h(b.dataset.gen)}. They'll be ready in a minute or two.`);
  }));
}

function markReviewsSeen(newest) {
  if (newest && newest > (localGet(LAST_SEEN, '') ?? '')) localSet(LAST_SEEN, newest);
}

function dueTable() {
  const rows = Object.entries(kb.stats.topics).filter(([, s]) => !s.archived).sort(([a], [b]) => a.localeCompare(b));
  if (!rows.length) return '<p class="muted">Nothing to quiz yet.</p>';
  return `<table class="plain"><thead><tr><th>Topic</th><th class="num">Due now</th><th class="num">Due today</th><th class="num">New</th><th class="num">Ready</th><th></th></tr></thead><tbody>
    ${rows.map(([t, s]) => `<tr><td>${h(t)}${s.priority !== 'normal' ? ` <span class="chip">${h(s.priority)}</span>` : ''}</td><td class="num">${s.due_now}</td><td class="num">${s.due_today}</td><td class="num">${s.new}</td>
      <td class="num">${kb.supply[t]?.ready ?? 0}</td><td class="num"><a href="?scope=${encodeURIComponent('topic:' + t)}">quiz</a></td></tr>`).join('')}
  </tbody></table>`;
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

async function beginSession(scope, size, mix) {
  const s = await api.startSession(formatScope(scope), size, mix);
  // recalls: fixed points to bring back once, after a few more questions. putOff: not offered again today.
  session = { ...s, i: 0, results: [], done: false, startFixes: [...s.fixes], recalls: [], putOff: new Set(), endFixes: 0 };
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
  if (!session?.current || ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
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
  const live = session.results.length ? await api.session(session.id) : { attempts: [], fixes: [], grading: false };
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
      <div class="row" style="margin-top:16px"><button id="again-btn">New session</button><a class="btn" href="dashboard.html">Dashboard</a></div>`;
    app.querySelector('#again-btn').addEventListener('click', () => { session = null; start(); });
  }
  const streak = live.streak ?? kb.stats.streak;
  app.querySelector('#sum-head').innerHTML = rows.length ? `
    <h1>${[solid && `${solid} solid`, partly && `${partly} partly there`, missed && `${missed} missed`].filter(Boolean).join(', ')}</h1>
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
