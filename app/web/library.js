// Library: add sources, plan and ingest them, review drafts, and top up topics with questions.
import { icon, pageHead, backLink, banner, topicName, topicArea, issuesBanner, escapeHtml as h, plural, noteHref, timeAgo, action, toast, activeJobs } from './common.js';
import { navigate } from './shell.js';
import { api, upload } from './api.js';
import { renderMarkdown } from '/core/markdown.js';
import { topicErrors } from '/core/topics.js';

const AUTO = 'Leave empty to let Claude choose';
/** The topic typed into a field: '' means Claude chooses. Throws on a malformed one. */
function topicFrom(input) {
  const t = input.value.trim();
  const err = t && !kb.topics.includes(t) && topicErrors(t)[0];
  if (err) throw new Error(err);
  return t;
}
const KIND_LABEL = { text: 'Text', markdown: 'Markdown', pdf: 'PDF', html: 'Web page', web: 'Web page', wikipedia: 'Wikipedia', youtube: 'YouTube', github: 'GitHub', man: 'Man page' };
const TRUST_LABEL = { primary: 'Main source', reference: 'Reference', secondary: 'Secondary' };
const TRUST_HELP = { primary: 'the authority on its subject: official docs, the book you are studying', reference: 'a trustworthy summary: Wikipedia, good tutorials', secondary: 'your own notes, transcripts, blog posts' };
let app, kb, route;
const picked = new Set(); // sources ticked for a combined ingest; survives re-renders

export async function mount(el, { on, onKbChange }) {
  app = el;
  await renderRoute();
  let t = null;
  const refresh = () => { clearTimeout(t); t = setTimeout(() => renderRoute({ soft: true }), 300); };
  onKbChange(refresh);
  on('job', j => { if (!['queued', 'running'].includes(j.status) || route.view === 'source') refresh(); });
}

async function renderRoute({ soft = false } = {}) {
  const p = new URLSearchParams(location.search);
  route = p.get('draft') ? { view: 'draft', id: p.get('draft') } : p.get('source') ? { view: 'source', id: p.get('source') } : { view: 'home' };
  // A soft refresh must not wipe what the learner is typing.
  if (soft && app.querySelector('textarea:focus, input:focus')) return;
  kb = await api.kb();
  if (route.view === 'draft') return renderDraft(route.id);
  if (route.view === 'source') return renderSource(route.id);
  return renderHome(soft);
}

const topicList = () => `<datalist id="topics">${kb.topics.map(t => `<option value="${h(t)}">`).join('')}</datalist>`;
const busy = pred => activeJobs().some(pred) || kb.jobs.some(pred);
const ingestIds = p => p.source_ids ?? [p.source_id];
const titlesOf = (sources, ids) => ids.map(id => sourceTitle(sources, id)).join(' + ');

// ---------------------------------------------------------------- home

async function renderHome(soft) {
  const { sources, drafts, tools } = await api.sources();
  const pending = drafts.filter(d => d.status === 'pending');
  const keepForm = soft && app.querySelector('#add-card');
  const formState = keepForm ? app.querySelector('#add-card') : null;
  app.innerHTML = `
    ${pageHead('Library', sources.length ? 'What your notes and questions are made from.' : 'Add something to learn from. Claude turns it into notes and questions.', sources.length ? `<button class="primary" id="add-toggle" aria-controls="add-card" aria-expanded="false">${icon('plus')}Add source</button>` : '')}
    ${issuesBanner(kb.errors)}
    <section class="card" id="add-slot"></section>
    ${pending.length ? `<section class="card"><div class="card-head"><div><h2>Waiting for you</h2><p>Notes Claude has drafted. Nothing is added until you approve it.</p></div></div>
      <div class="table-scroll"><table class="plain rows"><tbody>${pending.map(d => `<tr>
        <td><a href="?draft=${encodeURIComponent(d.id)}">${h(titlesOf(sources, d.source_ids))}</a><div class="sub">${h((d.topics?.length ? d.topics : [d.topic]).filter(Boolean).map(topicName).join(', '))}${d.focus ? ` · ${h(trunc(d.focus, 80))}` : ''}</div></td>
        <td class="nowrap muted opt">${plural(d.new_concepts, 'new concept')} · ${timeAgo(d.created)}</td>
        <td class="num">${d.errors ? `<span class="chip bad">${plural(d.errors, 'problem')}</span> ` : ''}<a class="btn small" href="?draft=${encodeURIComponent(d.id)}">Review</a></td></tr>`).join('')}</tbody></table></div></section>` : ''}
    ${sources.length ? `<section class="card"><div class="card-head"><div><h2>Sources</h2>${sources.length > 1 ? '<p>Tick related sources to have Claude read them together into one set of notes.</p>' : ''}</div></div>
      ${sourcesTable(sources)}<div id="together"></div></section>` : ''}
    ${Object.keys(kb.supply).length ? `<section class="card"><div class="card-head"><div><h2>Topics</h2>
      <p>Priority sets how often a topic comes up: high gets about three times as much as low. Archive one to stop being asked about it.${kb.automation.topup.enabled ? ` Claude writes more questions when fewer than ${kb.automation.topup.min_ready} are ready.` : ''}</p></div></div>
      ${topicsTable()}</section>` : ''}`;
  const slot = app.querySelector('#add-slot');
  if (formState) slot.replaceWith(formState);
  else { renderAddForm(slot, tools); slot.classList.toggle('hidden', sources.length > 0); }
  const toggle = app.querySelector('#add-toggle'), card = app.querySelector('#add-card');
  if (toggle) {
    const sync = () => toggle.setAttribute('aria-expanded', String(!card.classList.contains('hidden')));
    sync();
    toggle.addEventListener('click', () => { card.classList.toggle('hidden'); sync(); if (!card.classList.contains('hidden')) card.querySelector('[role=tab]').focus(); });
  }
  wireTopics();
  wireTogether(sources);
}

function sourceTitle(sources, id) { return sources.find(s => s.id === id)?.title ?? id; }
const trunc = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

function sourcesTable(sources) {
  for (const id of picked) if (!sources.some(s => s.id === id)) picked.delete(id);
  return `<div class="table-scroll"><table class="plain rows sources"><thead><tr><th><span class="visually-hidden">Select</span></th><th>Source</th><th class="num">Concepts</th><th class="num opt">Added</th></tr></thead><tbody>
    ${sources.slice().reverse().map(s => `<tr><td><input type="checkbox" class="pick" value="${h(s.id)}" ${picked.has(s.id) ? 'checked' : ''} aria-label="Select ${h(s.title)}"></td><td><a href="?source=${encodeURIComponent(s.id)}">${h(s.title)}</a><div class="sub">${h(KIND_LABEL[s.kind] ?? s.kind)}${s.plan ? ` · ${plural(s.plan.parts.length, 'part')}` : ''}</div></td>
      <td class="num">${s.ingests?.length ? s.concept_count : '<span class="chip pending">not read yet</span>'}</td><td class="num muted opt">${h(day(s.added))}</td></tr>`).join('')}
  </tbody></table></div>`;
}
const day = ts => new Date(ts.length > 10 ? ts : `${ts}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

/** The "read together" bar under the sources table. */
function wireTogether(sources) {
  const box = app.querySelector('#together');
  if (!box) return;
  const render = () => {
    const ids = sources.map(s => s.id).filter(id => picked.has(id));
    if (!ids.length) { box.innerHTML = ''; return; }
    const first = sources.find(s => s.id === ids[0]);
    const prior = box.querySelector('#t-topic')?.value ?? '';
    const priorFocus = box.querySelector('#t-focus')?.value ?? '';
    const ingested = ids.filter(id => sources.find(s => s.id === id).ingests?.length);
    box.innerHTML = `<div class="panel mt2">
      <div class="row"><b>Read ${plural(ids.length, 'source')} together</b><span class="spacer"></span><button class="ghost small" id="t-clear">Clear</button></div>
      <p class="small">${ids.map(id => h(sourceTitle(sources, id))).join(', ')}</p>
      ${ingested.length ? `<p class="small muted">${ingested.map(id => h(sourceTitle(sources, id))).join(', ')} ${ingested.length === 1 ? 'is' : 'are'} already in your notes. Claude only adds what's new.</p>` : ''}
      <div class="form-grid">
        <label for="t-topic">Topic</label><input type="text" id="t-topic" list="topics" value="${h(prior)}" placeholder="${AUTO}">
        <label for="t-focus">Focus</label><textarea id="t-focus" rows="2" placeholder="Leave empty for everything, or say what to cover: &quot;only the parts about rebasing&quot;">${h(priorFocus)}</textarea>
      </div>${topicList()}
      <div class="row end mt2"><button class="primary" id="t-go">Draft notes from ${plural(ids.length, 'source')}</button></div></div>`;
    box.querySelector('#t-clear').addEventListener('click', () => { picked.clear(); app.querySelectorAll('.pick').forEach(x => (x.checked = false)); render(); });
    action(box.querySelector('#t-go'), async () => {
      const topic = topicFrom(box.querySelector('#t-topic'));
      await api.ingestTogether({ source_ids: ids, ...(topic ? { topic } : {}), focus: box.querySelector('#t-focus').value });
      picked.clear();
      toast(`Drafting notes from ${plural(ids.length, 'source')} in one pass. You'll get a link to review the draft.`);
      renderRoute();
    });
  };
  app.querySelectorAll('.pick').forEach(cb => cb.addEventListener('change', () => { cb.checked ? picked.add(cb.value) : picked.delete(cb.value); render(); }));
  render();
}

function topicsTable() {
  const rows = Object.entries(kb.supply).sort(([a], [b]) => a.localeCompare(b));
  const n = kb.config.generate.default_n;
  const live = rows.filter(([, s]) => !s.archived), archived = rows.filter(([, s]) => s.archived);
  const generating = t => busy(j => j.kind === 'generate' && j.params.topic === t);
  const mastered = t => { const x = kb.stats.topics[t]; return x && x.concepts > 0 && x.mastered === x.concepts; };
  const row = ([t, s]) => `<tr class="${s.archived ? 'muted' : ''}">
      <td>${h(topicName(t))}${!s.archived && mastered(t) ? ' <span class="chip good" title="Every concept is mastered">mastered</span>' : ''}<div class="sub">${h(topicArea(t))}</div></td>
      <td class="num opt">${s.concepts}</td><td class="num">${s.ready} <span class="muted">of ${s.active} ready</span>${s.flagged ? `<div class="sub">${s.flagged} flagged</div>` : ''}</td>
      <td>${s.archived ? '' : `<select class="small prio" data-topic="${h(t)}" aria-label="Priority of ${h(topicName(t))}">${['high', 'normal', 'low'].map(p => `<option value="${p}" ${s.priority === p ? 'selected' : ''}>${p[0].toUpperCase()}${p.slice(1)}</option>`).join('')}</select>`}</td>
      <td><div class="acts">${s.archived
        ? `<button class="small" data-archive="${h(t)}" data-on="0">Bring back</button>`
        : `<button class="small ghost" data-archive="${h(t)}" data-on="1" title="Stop asking about this topic in daily review">Archive</button>
          <button class="small ghost" data-gen="${h(t)}" ${generating(t) ? 'disabled' : ''}>${generating(t) ? 'Writing…' : `Write ${n} questions`}</button>
          <a class="btn small" href="quiz.html?scope=${encodeURIComponent('topic:' + t)}" aria-label="Quiz ${h(topicName(t))}">Quiz</a>`}</div></td></tr>`;
  return `<div class="table-scroll"><table class="plain rows stacked"><thead><tr><th>Topic</th><th class="num opt">Concepts</th><th class="num" title="Questions that can be asked now, of all written">Questions</th><th>Priority</th><th></th></tr></thead><tbody>
    ${live.map(row).join('')}</tbody></table></div>
    ${archived.length ? `<details class="fold"><summary>${plural(archived.length, 'archived topic')}</summary>
      <div class="table-scroll"><table class="plain stacked"><tbody>${archived.map(row).join('')}</tbody></table></div></details>` : ''}`;
}

function wireTopics() {
  app.querySelectorAll('[data-gen]').forEach(b => action(b, async () => {
    await api.generate({ topic: b.dataset.gen });
    b.textContent = 'Writing…';
    toast(`Writing ${kb.config.generate.default_n} questions on ${h(topicName(b.dataset.gen))}.`);
  }));
  app.querySelectorAll('.prio').forEach(sel => sel.addEventListener('change', async () => {
    try { await api.focus({ topic: sel.dataset.topic, priority: sel.value }); toast(`${h(topicName(sel.dataset.topic))} now has ${sel.value} priority.`); }
    catch (e) { toast(h(e.message), 'bad'); }
  }));
  app.querySelectorAll('[data-archive]').forEach(b => action(b, async () => {
    const on = b.dataset.on === '1', t = b.dataset.archive;
    await api.focus({ topic: t, archived: on });
    toast(on ? `Archived ${h(topicName(t))}. Its history is kept, and you can bring it back below.` : `${h(topicName(t))} is back in your sessions.`);
    renderRoute();
  }));
}

// ---------------------------------------------------------------- add a source

const TABS = [
  ['file', 'File'], ['text', 'Paste text'], ['web', 'Web page'], ['wikipedia', 'Wikipedia'],
  ['youtube', 'YouTube'], ['github', 'GitHub docs'], ['man', 'Man page'],
];

function renderAddForm(slot, tools) {
  slot.id = 'add-card';
  slot.innerHTML = `<h2 class="card-head">Add a source</h2>
    <div class="tabs" role="tablist" aria-label="Kind of source">${TABS.map(([k, l], i) => `<button role="tab" data-tab="${k}" aria-selected="${i === 0}">${l}</button>`).join('')}</div>
    <form id="add-form" autocomplete="off">
      <div id="kind-fields"></div>
      <div class="form-grid mt2">
        <span class="label">Next</span>
        <div class="row" role="radiogroup" aria-label="What happens next">
          <label class="check"><input type="radio" name="then" value="ingest"> Draft notes now</label>
          <label class="check"><input type="radio" name="then" value="plan"> Split into parts first (books, big docs)</label>
          <label class="check"><input type="radio" name="then" value="none" checked> Only save it</label>
        </div>
      </div>
      <details class="fold plain"><summary>Title, topic and trust</summary><div class="form-grid">
        <label for="f-title">Title</label><input type="text" id="f-title" placeholder="Taken from the source">
        <label for="f-topic">Topic</label><input type="text" id="f-topic" list="topics" placeholder="${AUTO}">
        <label for="f-trust">Trust</label><select id="f-trust"><option value="">Usual for this kind</option>${Object.keys(TRUST_HELP).map(t => `<option value="${t}">${TRUST_LABEL[t]}: ${TRUST_HELP[t]}</option>`).join('')}</select>
      </div></details>
      ${topicList()}
      <div class="row mt"><button class="primary" id="add-btn" type="submit">Add source</button><span class="small muted" id="add-msg"></span></div>
    </form>`;
  const fields = slot.querySelector('#kind-fields');
  let kind = 'file', file = null;
  const missing = (tool, why) => (tools[tool] ? '' : banner('warn', `${h(tool)} is not installed, so ${why}.`));
  const show = k => {
    kind = k;
    slot.querySelectorAll('[data-tab]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.tab === k)));
    fields.innerHTML = {
      file: `<div class="dropzone" id="drop"><p>Drop a file here or <label class="btn small">choose one<input type="file" id="f-file" accept=".pdf,.md,.markdown,.mdx,.txt,.rst,.adoc,.html,.htm,.vtt,.srt" hidden></label></p>
          <p class="small">PDF (books, papers, slides), Markdown, plain text, saved HTML pages, or VTT/SRT transcripts.</p><p class="small" id="file-name"></p></div>
          ${missing('pdftotext', 'PDFs are read page by page by Claude directly (slower for long books). Install poppler to make this faster and cheaper')}`,
      text: `<div class="form-grid"><label for="f-text">Text</label><textarea id="f-text" rows="10" placeholder="Paste notes, an article, a transcript… Markdown headings are kept."></textarea>
          <label for="f-url">From</label><input type="url" id="f-url" placeholder="Optional URL it came from"></div>`,
      web: `<div class="form-grid"><label for="f-url">URLs</label><textarea id="f-url" rows="3" placeholder="One or more page URLs, one per line. llms.txt files work too."></textarea>
          <p class="hint small muted">Each page is saved and converted to Markdown. For documentation with a source repository, GitHub docs is cleaner.</p></div>`,
      wikipedia: `<div class="form-grid"><label for="f-url">Article</label><input type="text" id="f-url" placeholder="https://en.wikipedia.org/wiki/Two-phase_commit_protocol or an article title">
          <p class="hint small muted">Fetched through the Wikipedia API with its revision id, so citations point at exactly the version you studied.</p></div>`,
      youtube: `<div class="form-grid"><label for="f-url">Video</label><input type="url" id="f-url" placeholder="https://www.youtube.com/watch?v=…">
          <label for="f-text">Transcript</label><textarea id="f-text" rows="5" placeholder="Optional: paste the transcript (YouTube: … → Show transcript). Leave empty to download the captions."></textarea></div>
          ${missing('yt-dlp', 'captions cannot be downloaded; paste the transcript instead')}`,
      github: `<div class="form-grid"><label for="f-repo">Repository</label><input type="text" id="f-repo" placeholder="reactjs/react.dev or a github.com/…/tree/… URL">
          <label for="f-path">Folder</label><input type="text" id="f-path" placeholder="e.g. src/content/learn (empty for the whole repository)">
          <label for="f-ref">Branch or tag</label><input type="text" id="f-ref" placeholder="Default branch">
          <p class="hint small muted">Clones just that folder and keeps its Markdown, reStructuredText and AsciiDoc files, pinned to the commit. Examples: <code>reactjs/react.dev</code> + <code>src/content/learn</code>, <code>git/git</code> + <code>Documentation</code>.</p></div>
          ${missing('git', 'repositories cannot be cloned')}`,
      man: `<div class="form-grid"><label for="f-page">Page</label><input type="text" id="f-page" placeholder="git-rebase, ls, tcp…">
          <label for="f-section">Section</label><input type="text" id="f-section" placeholder="Optional, e.g. 7">
          <p class="hint small muted">Read from this machine, so it matches the version you have installed.</p></div>`,
    }[k];
    if (k === 'file') wireDrop();
  };
  const wireDrop = () => {
    const drop = fields.querySelector('#drop'), input = fields.querySelector('#f-file');
    const pick = f => { file = f; fields.querySelector('#file-name').textContent = f ? `${f.name} (${Math.max(1, Math.round(f.size / 1024))} KB)` : ''; };
    input.addEventListener('change', () => pick(input.files[0]));
    drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('over'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('over'); pick(e.dataTransfer.files[0]); });
  };
  slot.querySelectorAll('[data-tab]').forEach(b => b.addEventListener('click', () => show(b.dataset.tab)));
  show('file');

  const form = slot.querySelector('#add-form');
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const btn = slot.querySelector('#add-btn'), msg = slot.querySelector('#add-msg');
    const val = id => slot.querySelector(id)?.value?.trim() ?? '';
    const then = slot.querySelector('input[name=then]:checked').value;
    const body = { kind, title: val('#f-title'), trust: val('#f-trust'), topic: val('#f-topic'), auto_plan: then === 'plan', auto_ingest: then === 'ingest' };
    if (body.topic && topicErrors(body.topic).length) return toast(h(topicErrors(body.topic)[0]), 'bad');
    btn.disabled = true;
    try {
      if (kind === 'file') {
        if (!file) throw new Error('Choose a file first');
        msg.textContent = `Uploading ${file.name}…`;
        body.upload = (await upload(file)).upload;
      } else if (kind === 'text') Object.assign(body, { text: slot.querySelector('#f-text').value, url: val('#f-url'), kind: /^#\s/m.test(slot.querySelector('#f-text').value) ? 'markdown' : 'text' });
      else if (kind === 'web' || kind === 'wikipedia') body.url = val('#f-url');
      else if (kind === 'youtube') Object.assign(body, { url: val('#f-url'), text: slot.querySelector('#f-text').value });
      else if (kind === 'github') Object.assign(body, { repo: val('#f-repo'), path: val('#f-path'), ref: val('#f-ref') });
      else if (kind === 'man') Object.assign(body, { page: val('#f-page'), section: val('#f-section') });
      await api.addSource(body);
      msg.textContent = '';
      toast(`Adding the source${then === 'plan' ? ', then planning its parts' : then === 'ingest' ? ', then drafting notes' : ''}. Progress shows in the top bar.`);
      form.reset();
      file = null;
      show(kind);
    } catch (err) { msg.textContent = ''; toast(h(err.message), 'bad'); }
    finally { btn.disabled = false; }
  });
}

// ---------------------------------------------------------------- one source

async function renderSource(id) {
  let data;
  try { data = await api.source(id); }
  catch (e) { app.innerHTML = pageHead('Not found', '', '', backLink('library.html', 'Library')) + banner('bad', h(e.message)); return; }
  const { source: s, concepts, question_count, drafts } = data;
  const ingestedParts = new Set((s.ingests ?? []).map(i => i.part).filter(Boolean));
  const planning = busy(j => j.kind === 'plan' && j.params.source_id === id);
  const ingesting = busy(j => j.kind === 'ingest' && ingestIds(j.params).includes(id));
  const others = kb.sources.filter(x => x.id !== id);
  const topic = s.plan?.topic ?? s.topic ?? '';
  const pendingDrafts = drafts.filter(d => d.status === 'pending');
  app.innerHTML = `
    ${pageHead(h(s.title), `<span title="${h(TRUST_HELP[s.trust])}">${h(KIND_LABEL[s.kind] ?? s.kind)}</span> · ${plural(concepts.length, 'concept')}, ${plural(question_count, 'question')} · added ${h(day(s.added))}`,
      `<button id="show-text" aria-expanded="false">Read it</button>${concepts.length ? `<a class="btn primary" href="quiz.html?scope=${encodeURIComponent('source:' + s.id)}">Quiz this source</a>` : ''}`, backLink('library.html', 'Library'))}
    <section class="card hidden" id="text-box"></section>
    ${pendingDrafts.length ? `<section class="card"><h2 class="card-head">Waiting for you</h2><table class="plain rows"><tbody>${pendingDrafts.map(d => `<tr><td><a href="?draft=${encodeURIComponent(d.id)}">${h(d.focus ? trunc(d.focus, 90) : 'Whole source')}</a><div class="sub">${plural(d.new_concepts, 'new concept')} · ${timeAgo(d.created)}</div></td><td class="num"><a class="btn small" href="?draft=${encodeURIComponent(d.id)}">Review</a></td></tr>`).join('')}</tbody></table></section>` : ''}
    ${concepts.length ? `<section class="card"><h2 class="card-head">What you're learning from it</h2>
      ${Object.entries(Object.groupBy(concepts, c => c.topic)).map(([t, list]) => `<div class="row"><h3>${h(topicName(t))}</h3><span class="spacer"></span><button class="small ghost" data-gen-src="${h(t)}">Write more questions</button></div>
        <ul class="concept-list mt">${list.map(c => `<li><a href="${noteHref(c.note)}">${h(c.title)}</a></li>`).join('')}</ul>`).join('<div class="mt2"></div>')}</section>` : ''}
    <section class="card">
      <div class="card-head"><div><h2>${s.ingests?.length ? 'Draft more notes' : 'Draft notes'}</h2>
      <p>Claude reads the source and drafts notes for you to approve. ${s.ingests?.length ? 'What your notes already cover is not written again.' : 'Take a big source one chapter or section at a time.'}</p></div></div>
      <div class="form-grid">
        <label for="i-topic">Topic</label><input type="text" id="i-topic" list="topics" value="${h(topic)}" placeholder="${AUTO}">
        
        <label for="i-focus">Focus</label><textarea id="i-focus" rows="2" placeholder="Leave empty for the whole source, or name a part: &quot;Chapter 5, pages 151-197&quot;, &quot;files/branching.md and files/merging.md&quot;"></textarea>
        ${others.length ? `<span class="label">Together with</span><details class="fold plain"><summary>Other sources: <span id="with-n">none</span></summary>
          <div class="with-list">${others.map(o => `<label class="check small"><input type="checkbox" class="with" value="${h(o.id)}"> ${h(o.title)}</label>`).join('')}</div></details>` : ''}
      </div>${topicList()}
      <div class="row end mt2"><button class="primary" id="ingest-btn" ${ingesting ? 'disabled' : ''}>${ingesting ? 'Drafting…' : 'Draft notes'}</button></div>
    </section>
    <section class="card">
      <div class="card-head"><div><h2>Parts</h2><p>${s.plan ? h(s.plan.summary) : 'For books and big documentation sets: Claude splits the source into parts you can take one at a time.'}</p></div>
        <input type="text" id="plan-goal" aria-label="Goal" placeholder="Goal, e.g. interview prep">
        <button id="plan-btn" ${planning ? 'disabled' : ''}>${planning ? 'Planning…' : s.plan ? 'Split again' : 'Split into parts'}</button></div>
      ${s.plan ? `<table class="plain rows"><tbody>${s.plan.parts.map(p => `<tr><td><b>${h(p.label)}</b><div class="sub">${h(p.focus)}</div></td>
          <td class="num">${ingestedParts.has(p.id) ? '<span class="chip good">in your notes</span> ' : ''}<button class="small" data-part="${h(p.id)}" ${ingesting ? 'disabled' : ''}>${ingestedParts.has(p.id) ? 'Read again' : 'Draft notes'}</button></td></tr>`).join('')}</tbody></table>` : ''}
    </section>
    <section class="card">
      <details class="fold plain"><summary>About this source</summary><dl class="facts">
        ${s.origin ? `<dt>From</dt><dd>${/^https?:/.test(s.origin) ? `<a href="${h(s.origin)}" target="_blank" rel="noopener">${h(s.origin)}</a>` : h(s.origin)}</dd>` : ''}
        ${s.version ? `<dt>Version</dt><dd>${h(s.version)}</dd>` : ''}
        <dt>Saved</dt><dd>${h((s.retrieved ?? s.added).slice(0, 16).replace('T', ' '))}</dd>
        <dt>Trust</dt><dd>${h(TRUST_LABEL[s.trust] ?? s.trust)}: ${h(TRUST_HELP[s.trust] ?? '')}</dd>
        ${s.description ? `<dt>Notes</dt><dd>${h(s.description)}</dd>` : ''}
        <dt>Cite as</dt><dd><code>[@${h(s.id)} …]</code></dd></dl>
        ${s.ingests?.length ? '' : '<div class="row mt2"><button class="small" id="remove">Remove source</button></div>'}</details>
      ${s.ingests?.length ? `<details class="fold"><summary>Notes made from it</summary><table class="plain small"><tbody>${s.ingests.slice().reverse().map(i => `<tr><td class="nowrap muted">${h(day(i.ts))}</td>
        <td>${h(i.part ? s.plan?.parts.find(p => p.id === i.part)?.label ?? i.part : i.focus ? trunc(i.focus, 80) : 'Whole source')}${i.with?.length ? `<div class="sub">with ${i.with.map(w => `<a href="?source=${encodeURIComponent(w)}">${h(kb.sources.find(x => x.id === w)?.title ?? w)}</a>`).join(', ')}</div>` : ''}</td>
        <td class="nowrap">${plural(i.concepts.length, 'concept')}</td><td>${(i.notes ?? []).map(n => `<a href="${noteHref(n)}">${h(n.replace(/^notes\//, ''))}</a>`).join(', ')}</td></tr>`).join('')}</tbody></table></details>` : ''}
    </section>`;

  const topicVal = () => {
    return topicFrom(app.querySelector('#i-topic'));
  };
  const withIds = () => [...app.querySelectorAll('.with:checked')].map(x => x.value);
  app.querySelectorAll('.with').forEach(x => x.addEventListener('change', () => { app.querySelector('#with-n').textContent = withIds().length || 'none'; }));
  action(app.querySelector('#ingest-btn'), async () => {
    await api.ingest(id, { topic: topicVal(), focus: app.querySelector('#i-focus').value, with: withIds() });
    toast('Drafting notes. You\'ll get a link to review the draft when it\'s ready.');
    renderSource(id);
  });
  app.querySelectorAll('[data-part]').forEach(b => action(b, async () => {
    await api.ingest(id, { topic: topicVal(), part: b.dataset.part, with: withIds() });
    toast('Drafting notes for this part.');
    renderSource(id);
  }));
  action(app.querySelector('#plan-btn'), async () => { await api.plan(id, app.querySelector('#plan-goal').value.trim() || undefined); renderSource(id); });
  app.querySelectorAll('[data-gen-src]').forEach(b => action(b, async () => {
    await api.generate({ topic: b.dataset.genSrc, source: id });
    toast(`Writing questions on ${h(topicName(b.dataset.genSrc))} from ${h(s.title)}.`);
  }));
  const rm = app.querySelector('#remove');
  if (rm) action(rm, async () => {
    if (!confirm(`Remove "${s.title}" and its saved files?`)) return;
    await api.removeSource(id);
    navigate('library.html');
  });
  action(app.querySelector('#show-text'), async () => {
    const box = app.querySelector('#text-box'), closed = box.classList.toggle('hidden');
    app.querySelector('#show-text').setAttribute('aria-expanded', String(!closed));
    if (closed) return;
    const files = [s.text, ...s.files.filter(f => f !== s.text)].filter(f => !/\.(pdf|json|html?)$/.test(f));
    const load = async f => {
      const t = await api.sourceText(id, f);
      box.querySelector('pre').textContent = t.text ?? '';
      box.querySelector('.trunc').textContent = t.truncated ? `Showing the first 200 KB of ${Math.round(t.length / 1024)} KB.` : '';
    };
    box.innerHTML = `<div class="row">${files.length > 1 ? `<select id="t-file" aria-label="File">${files.slice(0, 500).map(f => `<option>${h(f)}</option>`).join('')}</select>` : ''}
      ${s.files.filter(f => f.endsWith('.pdf')).map(f => `<a class="btn small" target="_blank" href="/api/sources/${encodeURIComponent(id)}/file?file=${encodeURIComponent(f)}">Open PDF</a>`).join('')}
      <span class="small muted trunc"></span></div><pre class="log mt"></pre>`;
    box.querySelector('#t-file')?.addEventListener('change', e => load(e.target.value));
    if (files.length) await load(files[0]);
    else box.querySelector('pre').textContent = 'This source is a PDF without extracted text; Claude reads it directly.';
  });
}

// ---------------------------------------------------------------- one draft

async function renderDraft(id) {
  let d;
  try { ({ draft: d } = await api.draft(id)); }
  catch (e) { app.innerHTML = pageHead('Not found', '', '', backLink('library.html', 'Library')) + banner('bad', h(e.message)); return; }
  const source = kb.sources.find(s => s.id === d.source_id);
  const ids = d.source_ids ?? [d.source_id];
  const srcTitle = sid => kb.sources.find(x => x.id === sid)?.title ?? sid;
  const multi = ids.length > 1;
  const open = d.status === 'pending';
  const revising = busy(j => j.kind === 'ingest' && j.params.revise === id);
  const fresh = d.concepts.filter(c => c.status === 'new'), merged = d.concepts.filter(c => c.status === 'merge');
  const title = cid => d.concepts.find(c => c.id === cid)?.title ?? kb.concepts.find(c => c.id === cid)?.title ?? cid;
  const topicOf = cid => d.concepts.find(c => c.id === cid)?.topic ?? kb.concepts.find(c => c.id === cid)?.topic;
  const rel = c => (c.added_related ?? c.related).map(r => `<span class="chip" title="${h(r)}${topicOf(r) !== c.topic ? ` (${h(topicOf(r) ?? '?')})` : ''}">${h(title(r))}</span>`).join(' ');
  app.innerHTML = `
    ${pageHead(`Draft: ${h(multi ? `${ids.length} sources` : source?.title ?? d.source_id)}`,
      `${(d.topics?.length ? d.topics : [{ topic: d.topic, status: 'existing' }]).map(t => `${h(topicName(t.topic))}${t.status === 'new' ? ' (new topic)' : ''}`).join(', ')} · ${h(d.focus ?? 'whole source')} · ${timeAgo(d.created)}${d.revision_of ? ' · revised' : ''}`,
      open ? '' : `<span class="chip ${d.status === 'approved' ? 'good' : ''}">${h(d.status)}</span>`, backLink(source ? `?source=${encodeURIComponent(source.id)}` : 'library.html', source?.title ?? 'Library'))}
    <section class="card">
      <h2 class="card-head">What Claude found</h2>
      ${multi ? `<p class="small">From ${ids.map(sid => `<a href="?source=${encodeURIComponent(sid)}">${h(srcTitle(sid))}</a>`).join(', ')}</p>` : ''}
      <p>${h(d.summary)}</p>
      ${d.remaining ? `<p class="small"><b>Not covered yet:</b> ${h(d.remaining)}</p>` : ''}
      ${d.errors.length ? banner('bad', `<b>${plural(d.errors.length, 'problem')} to fix before you can approve this.</b> Ask Claude to revise it below.<ul>${d.errors.map(e => `<li>${h(e)}</li>`).join('')}</ul>`) : ''}
      ${d.warnings.length ? banner('warn', `<details><summary>${plural(d.warnings.length, 'thing')} worth checking</summary><ul>${d.warnings.map(e => `<li>${h(e)}</li>`).join('')}</ul></details>`) : ''}
    </section>
    <section class="card"><div class="card-head"><div><h2>New concepts</h2>${fresh.length ? "<p>Untick any you don't want to be quizzed on.</p>" : ''}</div></div>
      ${fresh.length ? `<div class="table-scroll"><table class="plain rows sources"><thead><tr><th><span class="visually-hidden">Keep</span></th><th>Concept</th>${multi ? '<th>From</th>' : ''}<th>Related</th></tr></thead><tbody>
      ${fresh.map(c => `<tr><td><input type="checkbox" class="keep" value="${h(c.id)}" checked ${open ? '' : 'disabled'} aria-label="Keep ${h(c.title)}"></td>
        <td><b>${h(c.title)}</b><div class="sub"><a href="#note-${h(c.note.split('#')[0])}">Read the note</a></div></td>
        ${multi ? `<td class="small">${(c.sources ?? []).map(sid => `<span class="chip">${h(srcTitle(sid))}</span>`).join(' ')}</td>` : ''}
        <td class="small">${rel(c) || '<span class="muted">none</span>'}</td></tr>`).join('')}</tbody></table></div>` : '<p class="empty">None: this adds to concepts you already have.</p>'}
      ${merged.length ? `<h3 class="mt2">Added to concepts you already have</h3><table class="plain small"><tbody>${merged.map(c => `<tr><td>${h(c.title)}</td><td>${rel(c)}${c.added_sources?.length ? ` now also cites ${c.added_sources.map(sid => `<span class="chip">${h(srcTitle(sid))}</span>`).join(' ')}` : ''}</td></tr>`).join('')}</tbody></table>` : ''}
    </section>
    ${d.notes.map(n => `<section class="card" id="note-${h(n.path)}"><div class="card-head"><div><h2>${h(n.path.replace(/^notes\/|\.md$/g, ''))}</h2></div><span class="chip ${n.status === 'new' ? 'good' : 'pending'}">${n.status === 'new' ? 'new note' : 'updates existing note'}</span></div>
      <details class="fold" ${d.notes.length === 1 ? 'open' : ''}><summary>Read the note</summary><div class="prose mt">${renderMarkdown(n.content).html}</div></details></section>`).join('')}
    ${open ? `<section class="card"><h2 class="card-head">Add these notes?</h2>
      <div class="row"><button class="primary" id="approve" ${d.errors.length ? 'disabled' : ''}>Approve and add</button>
        <label>and write <input type="number" id="gen-n" min="0" max="100" value="${kb.config.ingest?.generate_after ?? 15}"> questions</label>
        <span class="spacer"></span><button class="ghost" id="discard">Discard</button></div>
      <div class="form-grid mt2"><label for="feedback">Or change it</label><textarea id="feedback" rows="3" placeholder="What should change? e.g. &quot;Split the rebase concept in two&quot;, &quot;Link to dns.ttl&quot;, &quot;Put this under tools/remote-access&quot;"></textarea></div>
      <div class="row end mt"><button id="revise" ${revising ? 'disabled' : ''}>${revising ? 'Revising…' : 'Ask Claude to revise'}</button></div>
    </section>` : ''}`;
  if (!open) return;
  action(app.querySelector('#approve'), async () => {
    const exclude = [...app.querySelectorAll('.keep')].filter(x => !x.checked).map(x => x.value);
    const n = Number(app.querySelector('#gen-n').value) || 0;
    const res = await api.approve(id, { exclude, generate: n });
    toast(`Added ${plural(res.new_concepts.length, 'concept')}${res.jobs.length ? `; writing ${n} questions` : ''}.`, 'good');
    navigate(`library.html?source=${encodeURIComponent(d.source_id)}`);
  });
  action(app.querySelector('#discard'), async () => {
    if (!confirm('Discard this draft?')) return;
    await api.discard(id);
    navigate(`library.html?source=${encodeURIComponent(d.source_id)}`);
  });
  action(app.querySelector('#revise'), async () => {
    await api.revise(id, app.querySelector('#feedback').value.trim());
    toast('Claude is revising the draft. You\'ll get a link when the new version is ready.');
    renderDraft(id);
  });
}
