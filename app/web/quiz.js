import { topbar, boot, issuesBanner, escapeHtml as h, pct, plural, noteHref, localGet, localSet, action, toast, activeJobs, streakRepairBanner } from './common.js';
import { api, on, onKbChange } from './api.js';
import { parseScope, formatScope } from '/core/select.js';
import { clozeMatches, rubricOf, MISS, FULL } from '/core/grade.js';
import { renderMarkdown } from '/core/markdown.js';

topbar('quiz.html');
const LAST_SEEN = 'kb.lastSeenReview';
const TYPE_LABEL = { mc: 'multiple choice', cloze: 'fill in', short: 'short answer', long: 'explain' };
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
  const lastSeen = localGet(LAST_SEEN, null);
  const { reviews } = await api.reviews(lastSeen);
  renderStart(scope, reviews);
}

function currentScope() {
  const kind = app.querySelector('#scope-kind').value;
  if (kind === 'all') return { kind: 'all' };
  return { kind, value: app.querySelector(`#scope-${kind}`).value };
}

function renderStart(scope, reviews) {
  const topics = kb.topics;
  const sources = kb.sources.filter(s => s.ingested);
  app.innerHTML = `
    ${issuesBanner(kb.errors)}
    ${streakRepairBanner(kb.stats.streak)}
    ${reviews.length ? reviewedPanel(reviews) : ''}
    ${kb.concepts.length ? '' : `<div class="banner warn">No concepts yet. <a href="library.html">Add a source in the Library</a> to build notes and questions.</div>`}
    <section class="card">
      <h1>Start a quiz</h1>
      <div class="form-grid">
        <label for="scope-kind">Scope</label>
        <select id="scope-kind">
          <option value="all">All topics</option>
          <option value="topic">One topic</option>
          <option value="concept">One concept + related</option>
          ${sources.length ? '<option value="source">One source</option>' : ''}
        </select>
        <label for="scope-topic" class="for-topic">Topic</label>
        <select id="scope-topic" class="for-topic">${topics.map(t => `<option>${h(t)}</option>`).join('')}</select>
        <label for="scope-concept" class="for-concept">Concept</label>
        <select id="scope-concept" class="for-concept">${topics.map(t => `<optgroup label="${h(t)}">${
          kb.concepts.filter(c => c.topic === t).map(c => `<option value="${h(c.id)}">${h(c.title)}</option>`).join('')}</optgroup>`).join('')}</select>
        <label for="scope-source" class="for-source">Source</label>
        <select id="scope-source" class="for-source">${sources.map(s => `<option value="${h(s.id)}">${h(s.title)}</option>`).join('')}</select>
        <label for="size">Questions</label>
        <input id="size" type="number" min="1" max="200" value="${kb.config.session_size}" style="width:90px">
      </div>
      <p id="preview" class="muted small" style="margin:14px 0"></p>
      <div id="shortage"></div>
      <div class="row"><button class="primary" id="go">Start</button><span class="muted small" id="status"></span></div>
    </section>
    <section class="card">
      <h2>Due by topic</h2>
      ${dueTable()}
    </section>`;

  const kind = app.querySelector('#scope-kind'), size = app.querySelector('#size');
  kind.value = [...kind.options].some(o => o.value === scope.kind) ? scope.kind : 'all';
  if (scope.value) {
    const sel = app.querySelector(`#scope-${scope.kind}`);
    if (sel && [...sel.options].some(o => o.value === scope.value)) sel.value = scope.value;
  }
  let timer = null;
  const update = () => {
    for (const k of ['topic', 'concept', 'source']) app.querySelectorAll(`.for-${k}`).forEach(e => e.classList.toggle('hidden', kind.value !== k));
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const n = Number(size.value) || kb.config.session_size;
      const p = await api.preview(formatScope(currentScope()), n);
      app.querySelector('#preview').textContent = `${plural(p.concepts, 'concept')} in scope · ${p.due} due · ${p.fresh} new · ${plural(p.ready, 'question')} ready`;
      app.querySelector('#go').disabled = p.ready === 0;
      renderShortage(p.short_topics, n - p.ready);
    }, 120);
  };
  app.querySelectorAll('select, input').forEach(e => e.addEventListener('input', update));
  update();
  updateStatus();
  action(app.querySelector('#go'), async () => {
    const sc = currentScope();
    localSet('kb.scope', formatScope(sc));
    history.replaceState(null, '', `?scope=${encodeURIComponent(formatScope(sc))}`);
    markReviewsSeen(reviews[0]?.ts);
    await beginSession(sc, Number(size.value) || kb.config.session_size);
  });
  app.querySelector('#dismiss-reviews')?.addEventListener('click', () => { markReviewsSeen(reviews[0]?.ts); app.querySelector('#reviewed').remove(); });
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

function reviewedPanel(reviews) {
  const differ = reviews.filter(r => r.differs).length;
  return `<section class="card" id="reviewed">
    <div class="row"><h2 style="margin:0">Reviewed since last time</h2><span class="spacer"></span>
      <button class="ghost small" id="dismiss-reviews">Dismiss</button></div>
    <p class="muted small">${plural(reviews.length, 'review')}${differ ? `, ${differ} where Claude's grade differs from yours` : ', all agreeing with your self-grade'}. Claude's grade is final; flag the question if the rubric itself is wrong.</p>
    ${reviews.map(reviewItem).join('')}
  </section>`;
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

async function beginSession(scope, size) {
  const s = await api.startSession(formatScope(scope), size);
  session = { ...s, i: 0, results: [], done: false };
  renderQuestion();
}

function renderQuestion() {
  if (session.i >= session.items.length) return finish();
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
        <span class="chip">${h({ due: 'due', weak: 'weak', new: 'new' }[item.reason])}</span>
        <span class="spacer"></span>
        <button class="ghost small" id="know-btn" title="Archive this concept: stop asking about it">✓ I know this</button>
        <button class="ghost small" id="flag-btn" title="Report a wrong, ambiguous or badly written question">⚑ Flag</button>
        <button class="ghost small" id="end-btn">End session</button>
      </div>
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
    const { attempt, grade } = await api.attempt({
      question_id: st.q.id, session_id: session.id, response: st.response,
      confidence: st.confidence, duration_ms: st.duration, ...extra,
    });
    st.saved = true;
    session.results.push({ q: st.q, item: st.item, attempt, grade });
    if (rerender) {
      box.querySelectorAll('.row').forEach(r => r.remove());
      const msg = attempt.needs_review
        ? `<div class="verdict pending">Saved. Provisional ${pct(grade.score)}; Claude grades it after the session.</div>`
        : `<div class="verdict bad">Saved as incorrect.</div>`;
      box.insertAdjacentHTML('beforeend', `${msg}<div class="row" style="margin-top:12px"><span class="spacer"></span><button class="primary" id="next-btn">${nextLabel()}</button></div>`);
    }
    const next = box.querySelector('#next-btn');
    next.disabled = false;
    next.addEventListener('click', () => { session.i++; renderQuestion(); });
    next.focus();
  } catch (e) {
    box.querySelectorAll('button').forEach(b => (b.disabled = false));
    box.insertAdjacentHTML('afterbegin', `<div class="banner bad">Could not save this attempt: ${h(e.message)}</div>`);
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
  let queued = [];
  if (session.results.length) {
    try { ({ jobs: queued } = await api.endSession(session.id)); } catch (e) { toast(`✗ ${h(e.message)}`, 'bad'); }
  }
  session.queued = queued;
  await refreshSummary();
}

async function refreshSummary() {
  const live = session.results.length ? await api.session(session.id) : { attempts: [], grading: false };
  renderSummary(live);
}

function renderSummary(live) {
  const byId = new Map(live.attempts.map(a => [a.id, a]));
  const rows = session.results.map(r => ({ ...r, live: byId.get(r.attempt.id) }));
  const scoreOf = r => r.live?.score ?? r.grade.score;
  const statusOf = r => r.live?.status ?? r.grade.status;
  const pending = rows.filter(r => statusOf(r) === 'pending').length;
  const score = rows.length ? rows.reduce((a, r) => a + scoreOf(r), 0) / rows.length : null;
  const missed = new Map();
  for (const r of rows) for (const [cid, s] of Object.entries(r.live?.per_concept ?? r.grade.perConcept)) if (s < MISS) missed.set(cid, (missed.get(cid) ?? 0) + 1);
  const reviewed = rows.filter(r => r.live?.review);
  if (!pending && reviewed.length) markReviewsSeen(reviewed.map(r => r.live.review.ts).sort().at(-1));
  const generating = (session.queued ?? []).filter(j => j.kind === 'generate');

  app.innerHTML = `
    <section class="card">
      <h1>Session complete</h1>
      ${rows.length ? `<div class="row" style="align-items:baseline;gap:16px;margin:8px 0 4px">
        <span class="big-score">${pct(score)}</span>
        <span class="muted">${rows.length} answered${pending ? ` · ${pending} pending review, score is provisional` : ''}</span></div>` :
        '<p class="muted">No questions answered.</p>'}
      ${pending ? `<p class="small" style="margin-top:10px">${live.grading
        ? `<span class="spinner" style="display:inline-block;vertical-align:middle"></span> Claude is grading ${plural(pending, 'written answer')}. Results appear here when it's done, usually within a minute.`
        : `${plural(pending, 'answer')} waiting for Claude. <button class="small" id="grade-now">Grade now</button>`}</p>` : ''}
      ${generating.length ? `<p class="small muted">Also writing new questions for ${generating.map(j => `<b>${h(j.params.topic)}</b>`).join(', ')} so your next session has enough.</p>` : ''}
    </section>
    ${missed.size ? `<section class="card"><h2>Concepts to revisit</h2><ul>
      ${[...missed.keys()].map(id => { const c = kb.concepts.find(x => x.id === id); if (!c) return '';
        return `<li><a href="${noteHref(c.note)}">${h(c.title)}</a> <span class="muted small">${h(c.topic)}</span> · <a class="small" href="?scope=${encodeURIComponent('concept:' + id)}">quiz with related</a></li>`; }).join('')}
    </ul></section>` : ''}
    ${rows.length ? `<section class="card"><h2>Questions</h2><table class="plain"><tbody>
      ${rows.map(r => `<tr><td>${h(truncate(promptOf(r.q), 110))}</td>
        <td class="num">${statusOf(r) === 'pending' ? `<span class="chip pending">${pct(scoreOf(r))} pending</span>`
          : scoreOf(r) >= FULL ? '<span class="chip good">✓</span>' : `<span class="chip bad">${pct(scoreOf(r))}</span>`}</td></tr>`).join('')}
    </tbody></table></section>` : ''}
    ${reviewed.length ? `<section class="card"><h2>Claude's feedback</h2>${reviewed.map(r => reviewItem(r.live.review)).join('')}</section>` : ''}
    ${session.short_topics?.length && session.items.length < session.size ? `<div class="banner warn small">This session was ${session.size - session.items.length} short of ${session.size}: not enough unseen questions in ${session.short_topics.map(t => `<b>${h(t)}</b>`).join(', ')}.${kb.automation.topup.enabled ? ' New ones are generated automatically when a topic runs low.' : ''}</div>` : ''}
    <div class="row"><button class="primary" id="again-btn">New session</button><a class="btn" href="dashboard.html">Dashboard</a></div>`;
  const g = app.querySelector('#grade-now');
  if (g) action(g, async () => { await api.review(); await refreshSummary(); });
  app.querySelector('#again-btn').addEventListener('click', () => { session = null; start(); });
}
