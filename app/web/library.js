// Library: add sources, plan and ingest them, review drafts, and top up topics with questions.
import { topbar, boot, issuesBanner, escapeHtml as h, plural, noteHref, timeAgo, action, toast, activeJobs } from './common.js';
import { api, upload, on, onKbChange } from './api.js';
import { renderMarkdown } from '/core/markdown.js';
import { topicErrors } from '/core/topics.js';

topbar('library.html');
const AUTO = 'Empty: Claude chooses, reusing your existing topics';
/** The topic typed into a field: '' means Claude chooses. Throws on a malformed one. */
function topicFrom(input) {
  const t = input.value.trim();
  const err = t && !kb.topics.includes(t) && topicErrors(t)[0];
  if (err) throw new Error(err);
  return t;
}
const KIND_LABEL = { text: 'text', markdown: 'markdown', pdf: 'PDF', html: 'HTML', web: 'web', wikipedia: 'Wikipedia', youtube: 'YouTube', github: 'GitHub', man: 'man page' };
const TRUST_HELP = { primary: 'the authority on its subject: official docs, the book you are studying', reference: 'a trustworthy summary: Wikipedia, good tutorials', secondary: 'your own notes, transcripts, blog posts' };
let app, kb, route;
const picked = new Set(); // sources ticked for a combined ingest; survives re-renders

boot(async el => {
  app = el;
  await renderRoute();
  let t = null;
  const refresh = () => { clearTimeout(t); t = setTimeout(() => renderRoute({ soft: true }), 300); };
  onKbChange(refresh);
  on('job', j => { if (!['queued', 'running'].includes(j.status) || route.view === 'source') refresh(); });
  addEventListener('popstate', () => renderRoute());
});

function go(href) { history.pushState(null, '', href); renderRoute(); scrollTo(0, 0); }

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

document.addEventListener('click', e => {
  const a = e.target.closest('a[data-nav]');
  if (a && !e.metaKey && !e.ctrlKey) { e.preventDefault(); go(a.getAttribute('href')); }
});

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
    ${issuesBanner(kb.errors)}
    ${pending.length ? `<section class="card"><h2>Drafts to review</h2>
      <p class="muted small">Claude's proposed notes and concepts. Nothing is added to the knowledge base until you approve.</p>
      <table class="plain"><tbody>${pending.map(d => `<tr>
        <td><a href="?draft=${encodeURIComponent(d.id)}" data-nav>${h(titlesOf(sources, d.source_ids))}</a><div class="small muted">${h(d.topics?.length ? d.topics.join(', ') : d.topic ?? '')}${d.topic_mode === 'auto' ? ' (chosen by Claude)' : ''}${d.focus ? ` · ${h(trunc(d.focus, 80))}` : ''}</div></td>
        <td class="small">${plural(d.new_concepts, 'new concept')}, ${plural(d.notes, 'note')}</td>
        <td class="small">${d.errors ? `<span class="chip bad">${plural(d.errors, 'problem')}</span>` : '<span class="chip good">valid</span>'}</td>
        <td class="small muted num">${timeAgo(d.created)}</td></tr>`).join('')}</tbody></table></section>` : ''}
    <section class="card" id="add-slot"></section>
    <section class="card"><h2>Sources</h2>${sources.length > 1 ? '<p class="muted small">Tick closely related sources to ingest them together: one Claude call reads them all and writes one set of notes, citing each source where it contributes.</p>' : ''}
      ${sourcesTable(sources)}<div id="together"></div></section>
    <section class="card"><h2>Topics</h2>
      <p class="muted small">Questions ready = can be asked now. <b>Priority</b> sets each topic's share of All-topics sessions (high gets about 3× low). <b>Archive</b> topics you know well to stop seeing them; their history is kept. ${kb.automation.topup.enabled ? `Topics you study are topped up automatically when fewer than ${kb.automation.topup.min_ready} are ready.` : ''}</p>
      ${topicsTable()}</section>`;
  const slot = app.querySelector('#add-slot');
  if (formState) slot.replaceWith(formState);
  else renderAddForm(slot, tools);
  wireTopics();
  wireTogether(sources);
}

function sourceTitle(sources, id) { return sources.find(s => s.id === id)?.title ?? id; }
const trunc = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

function sourcesTable(sources) {
  if (!sources.length) return '<p class="muted">No sources yet. Add one above: a book PDF, documentation, a Wikipedia article, a video transcript or your own notes.</p>';
  for (const id of picked) if (!sources.some(s => s.id === id)) picked.delete(id);
  return `<table class="plain"><thead><tr><th><span class="visually-hidden">Select</span></th><th>Source</th><th>Kind</th><th>Trust</th><th class="num">Concepts</th><th class="num">Ingested</th><th class="num">Added</th></tr></thead><tbody>
    ${sources.slice().reverse().map(s => `<tr><td><input type="checkbox" class="pick" value="${h(s.id)}" ${picked.has(s.id) ? 'checked' : ''} aria-label="Select ${h(s.title)}"></td><td><a href="?source=${encodeURIComponent(s.id)}" data-nav>${h(s.title)}</a><div class="small muted"><code>${h(s.id)}</code>${s.plan ? ` · ${plural(s.plan.parts.length, 'part')}` : ''}</div></td>
      <td class="small">${h(KIND_LABEL[s.kind] ?? s.kind)}</td><td class="small">${h(s.trust)}</td>
      <td class="num">${s.concept_count}</td><td class="num">${s.ingests?.length ? `${s.ingests.length}×` : '–'}</td><td class="num small muted">${h(s.added)}</td></tr>`).join('')}
  </tbody></table>`;
}

/** The "ingest selected together" bar under the sources table. */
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
    box.innerHTML = `<div class="flagbox" style="margin-top:14px">
      <p style="margin:0 0 10px"><b>Ingest ${plural(ids.length, 'source')} together:</b> ${ids.map(id => h(sourceTitle(sources, id))).join(', ')}
        <button class="ghost small" id="t-clear">Clear</button></p>
      ${ingested.length ? `<p class="small muted">${ingested.map(id => h(sourceTitle(sources, id))).join(', ')} ${ingested.length === 1 ? 'is' : 'are'} already ingested. Claude reads the existing notes and adds only what the sources add, so you can re-include one for context.</p>` : ''}
      <div class="form-grid">
        <label for="t-topic">Topic</label><input type="text" id="t-topic" list="topics" value="${h(prior)}" placeholder="${AUTO}">
        <label for="t-focus">Cover</label><textarea id="t-focus" rows="2" placeholder="Leave empty for everything in them, or narrow it: &quot;only the parts about rebasing&quot;">${h(priorFocus)}</textarea>
      </div>${topicList()}
      <div class="row" style="margin-top:10px"><button class="primary" id="t-go">Draft notes from ${plural(ids.length, 'source')}</button></div></div>`;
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
  if (!rows.length) return '<p class="muted">No topics yet. Ingest a source to create one.</p>';
  const n = kb.config.generate.default_n;
  const live = rows.filter(([, s]) => !s.archived), archived = rows.filter(([, s]) => s.archived);
  const generating = t => busy(j => j.kind === 'generate' && j.params.topic === t);
  const mastered = t => { const x = kb.stats.topics[t]; return x && x.concepts > 0 && x.mastered === x.concepts; };
  const row = ([t, s]) => `<tr class="${s.archived ? 'muted' : ''}">
      <td>${h(t)}${!s.archived && mastered(t) ? ' <span class="chip good" title="Every concept is mastered">mastered</span>' : ''}</td>
      <td class="num">${s.concepts}</td><td class="num">${s.active}</td><td class="num">${s.ready}</td><td class="num">${s.flagged || ''}</td>
      <td>${s.archived ? '' : `<select class="small prio" data-topic="${h(t)}" aria-label="Priority of ${h(t)}">${['high', 'normal', 'low'].map(p => `<option value="${p}" ${s.priority === p ? 'selected' : ''}>${p}</option>`).join('')}</select>`}</td>
      <td class="num" style="white-space:nowrap">${s.archived
        ? `<button class="small" data-archive="${h(t)}" data-on="0">Unarchive</button>`
        : `<button class="small" data-gen="${h(t)}" ${generating(t) ? 'disabled' : ''}>${generating(t) ? 'Generating…' : `Generate ${n}`}</button>
          <a class="btn small" href="quiz.html?scope=${encodeURIComponent('topic:' + t)}">Quiz</a>
          <button class="small ghost" data-archive="${h(t)}" data-on="1" title="Stop asking about this topic in All-topics sessions">Archive</button>`}</td></tr>`;
  return `<table class="plain"><thead><tr><th>Topic</th><th class="num">Concepts</th><th class="num">Questions</th><th class="num">Ready</th><th class="num">Flagged</th><th>Priority</th><th></th></tr></thead><tbody>
    ${live.map(row).join('')}</tbody></table>
    ${archived.length ? `<details style="margin-top:12px"><summary class="small muted" style="cursor:pointer">${plural(archived.length, 'archived topic')}: not in All-topics sessions, due counts or top-ups</summary>
      <table class="plain"><tbody>${archived.map(row).join('')}</tbody></table></details>` : ''}`;
}

function wireTopics() {
  app.querySelectorAll('[data-gen]').forEach(b => action(b, async () => {
    await api.generate({ topic: b.dataset.gen });
    b.textContent = 'Generating…';
    toast(`Writing ${kb.config.generate.default_n} questions for ${h(b.dataset.gen)}.`);
  }));
  app.querySelectorAll('.prio').forEach(sel => sel.addEventListener('change', async () => {
    try { await api.focus({ topic: sel.dataset.topic, priority: sel.value }); toast(`${h(sel.dataset.topic)}: ${sel.value} priority.`); }
    catch (e) { toast(`✗ ${h(e.message)}`, 'bad'); }
  }));
  app.querySelectorAll('[data-archive]').forEach(b => action(b, async () => {
    const on = b.dataset.on === '1', t = b.dataset.archive;
    await api.focus({ topic: t, archived: on });
    toast(on ? `Archived ${h(t)}. Its history is kept; unarchive it any time below.` : `${h(t)} is back in your sessions.`);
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
  slot.innerHTML = `<h2>Add a source</h2>
    <p class="muted small">The original is saved under <code>sources/</code> with where it came from and when, so notes can cite it and you can re-check them later.</p>
    <div class="tabs" role="tablist">${TABS.map(([k, l], i) => `<button role="tab" data-tab="${k}" aria-selected="${i === 0}">${l}</button>`).join('')}</div>
    <form id="add-form" autocomplete="off">
      <div id="kind-fields"></div>
      <div class="form-grid" style="margin-top:12px">
        <label for="f-title">Title</label><input type="text" id="f-title" placeholder="Optional; taken from the source when empty">
        <label for="f-trust">Trust</label><select id="f-trust"><option value="">Default for this kind</option>${Object.keys(TRUST_HELP).map(t => `<option value="${t}">${t}: ${TRUST_HELP[t]}</option>`).join('')}</select>
        <label for="f-topic">Topic</label><input type="text" id="f-topic" list="topics" placeholder="Optional. Empty: Claude chooses when it ingests">
        <label>Then</label>
        <div class="row small">
          <label><input type="radio" name="then" value="none" checked> Just add it</label>
          <label><input type="radio" name="then" value="plan"> Plan parts (books, doc sets)</label>
          <label><input type="radio" name="then" value="ingest"> Ingest it now</label>
        </div>
      </div>
      ${topicList()}
      <div class="row" style="margin-top:14px"><button class="primary" id="add-btn" type="submit">Add source</button><span class="small muted" id="add-msg"></span></div>
    </form>`;
  const fields = slot.querySelector('#kind-fields');
  let kind = 'file', file = null;
  const missing = (tool, why) => (tools[tool] ? '' : `<p class="banner warn small">${h(tool)} is not installed, so ${why}.</p>`);
  const show = k => {
    kind = k;
    slot.querySelectorAll('[data-tab]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.tab === k)));
    fields.innerHTML = {
      file: `<div class="dropzone" id="drop"><p>Drop a file here or <label class="btn small" style="display:inline-flex">choose one<input type="file" id="f-file" accept=".pdf,.md,.markdown,.mdx,.txt,.rst,.adoc,.html,.htm,.vtt,.srt" hidden></label></p>
          <p class="small">PDF (books, papers, slides), Markdown, plain text, saved HTML pages, or VTT/SRT transcripts.</p><p class="small" id="file-name"></p></div>
          ${missing('pdftotext', 'PDFs are read page by page by Claude directly (slower for long books). Install poppler for faster, cheaper ingests')}`,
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
          <label for="f-section">Section</label><input type="text" id="f-section" placeholder="Optional, e.g. 7" style="width:90px">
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
    } catch (err) { msg.textContent = ''; toast(`✗ ${h(err.message)}`, 'bad'); }
    finally { btn.disabled = false; }
  });
}

// ---------------------------------------------------------------- one source

async function renderSource(id) {
  let data;
  try { data = await api.source(id); }
  catch (e) { app.innerHTML = `<p><a href="library.html" data-nav>← Library</a></p><div class="banner bad">${h(e.message)}</div>`; return; }
  const { source: s, concepts, question_count, drafts } = data;
  const ingestedParts = new Set((s.ingests ?? []).map(i => i.part).filter(Boolean));
  const planning = busy(j => j.kind === 'plan' && j.params.source_id === id);
  const ingesting = busy(j => j.kind === 'ingest' && ingestIds(j.params).includes(id));
  const others = kb.sources.filter(x => x.id !== id);
  const topic = s.plan?.topic ?? s.topic ?? '';
  const pendingDrafts = drafts.filter(d => d.status === 'pending');
  app.innerHTML = `
    <p><a href="library.html" data-nav>← Library</a></p>
    <section class="card">
      <div class="row"><h1 style="margin:0">${h(s.title)}</h1><span class="chip">${h(KIND_LABEL[s.kind] ?? s.kind)}</span><span class="chip" title="${h(TRUST_HELP[s.trust])}">${h(s.trust)}</span></div>
      <table class="plain small" style="margin-top:10px"><tbody>
        <tr><td>ID</td><td><code>${h(s.id)}</code> · cite as <code>[@${h(s.id)} …]</code></td></tr>
        ${s.origin ? `<tr><td>From</td><td>${/^https?:/.test(s.origin) ? `<a href="${h(s.origin)}" target="_blank" rel="noopener">${h(s.origin)}</a>` : h(s.origin)}</td></tr>` : ''}
        <tr><td>Version</td><td>${h(s.version ?? '–')}</td></tr>
        <tr><td>Retrieved</td><td>${h((s.retrieved ?? s.added).slice(0, 16).replace('T', ' '))}</td></tr>
        ${s.description ? `<tr><td>Notes</td><td>${h(s.description)}</td></tr>` : ''}
        <tr><td>In the KB</td><td>${plural(concepts.length, 'concept')}, ${plural(question_count, 'question')}</td></tr>
      </tbody></table>
      <div class="row" style="margin-top:12px">
        ${concepts.length ? `<a class="btn primary" href="quiz.html?scope=${encodeURIComponent('source:' + s.id)}">Quiz this source</a>` : ''}
        <button id="show-text">Show text</button>
        ${!s.ingests?.length ? '<span class="spacer"></span><button class="ghost" id="remove">Remove source</button>' : ''}
      </div>
      <div id="text-box"></div>
    </section>
    ${pendingDrafts.length ? `<section class="card"><h2>Drafts to review</h2><ul>${pendingDrafts.map(d => `<li><a href="?draft=${encodeURIComponent(d.id)}" data-nav>${h(d.focus ? trunc(d.focus, 90) : 'Whole source')}</a> <span class="small muted">${plural(d.new_concepts, 'new concept')} · ${timeAgo(d.created)}</span></li>`).join('')}</ul></section>` : ''}
    <section class="card">
      <h2>Ingest</h2>
      <p class="muted small">Claude reads the source and drafts notes and concepts for you to review. Big sources go best in parts: one chapter or doc section per run. Anything already in this topic's notes is not written again.</p>
      <div class="form-grid">
        <label for="i-topic">Topic</label><input type="text" id="i-topic" list="topics" value="${h(topic)}" placeholder="${AUTO}">
        ${topic ? `<span class="hint small muted">Suggested ${s.plan?.topic ? 'by the plan' : 'when the source was added'}. Clear it to let Claude choose.</span>` : ''}
        <label for="i-focus">Cover</label><textarea id="i-focus" rows="2" placeholder="Leave empty for the whole source, or describe a part: &quot;Chapter 5, pages 151-197&quot;, &quot;files/branching.md and files/merging.md&quot;"></textarea>
        ${others.length ? `<label>Together with</label><details><summary class="small muted" style="cursor:pointer">Other related sources to read in the same pass (<span id="with-n">none</span>)</summary>
          <div style="display:grid;gap:4px;margin-top:6px;max-height:220px;overflow:auto">${others.map(o => `<label class="small" style="color:var(--ink);display:flex;gap:8px"><input type="checkbox" class="with" value="${h(o.id)}"> ${h(o.title)} <span class="muted">${h(KIND_LABEL[o.kind] ?? o.kind)}${o.ingested ? ', ingested' : ''}</span></label>`).join('')}</div></details>` : ''}
      </div>${topicList()}
      <div class="row" style="margin-top:12px"><button class="primary" id="ingest-btn" ${ingesting ? 'disabled' : ''}>${ingesting ? 'Drafting…' : 'Draft notes'}</button></div>
    </section>
    <section class="card">
      <div class="row"><h2 style="margin:0">Parts</h2><span class="spacer"></span>
        <input type="text" id="plan-goal" placeholder="Optional goal, e.g. interview prep" style="max-width:240px">
        <button id="plan-btn" ${planning ? 'disabled' : ''}>${planning ? 'Planning…' : s.plan ? 'Re-plan' : 'Plan parts'}</button></div>
      ${s.plan ? `<p class="small muted" style="margin-top:8px">${h(s.plan.summary)}</p>
        <table class="plain"><tbody>${s.plan.parts.map(p => `<tr><td><b>${h(p.label)}</b><div class="small muted">${h(p.focus)}</div></td>
          <td class="num" style="white-space:nowrap">${ingestedParts.has(p.id) ? '<span class="chip good">ingested</span> ' : ''}<button class="small" data-part="${h(p.id)}" ${ingesting ? 'disabled' : ''}>${ingestedParts.has(p.id) ? 'Again' : 'Ingest'}</button></td></tr>`).join('')}</tbody></table>`
        : '<p class="muted small" style="margin-top:8px">Claude reads the table of contents or file index and splits the source into parts you can ingest one at a time. Useful for books and documentation sets.</p>'}
    </section>
    ${s.ingests?.length ? `<section class="card"><h2>History</h2><table class="plain small"><tbody>${s.ingests.slice().reverse().map(i => `<tr><td>${h(i.ts.slice(0, 10))}</td>
      <td>${h(i.part ? s.plan?.parts.find(p => p.id === i.part)?.label ?? i.part : i.focus ? trunc(i.focus, 80) : 'Whole source')}</td>
      <td>${plural(i.concepts.length, 'concept')}${i.with?.length ? `<div class="muted">with ${i.with.map(w => `<a href="?source=${encodeURIComponent(w)}" data-nav>${h(kb.sources.find(x => x.id === w)?.title ?? w)}</a>`).join(', ')}</div>` : ''}</td><td>${(i.notes ?? []).map(n => `<a href="${noteHref(n)}">${h(n.replace(/^notes\//, ''))}</a>`).join(', ')}</td></tr>`).join('')}</tbody></table></section>` : ''}
    ${concepts.length ? `<section class="card"><h2>Concepts from this source</h2><ul class="small">${concepts.map(c => `<li><a href="${noteHref(c.note)}">${h(c.title)}</a> <span class="muted">${h(c.topic)}</span></li>`).join('')}</ul>
      <div class="row">${[...new Set(concepts.map(c => c.topic))].map(t => `<button class="small" data-gen-src="${h(t)}">Generate questions for ${h(t)} from this source</button>`).join('')}</div></section>` : ''}`;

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
    toast(`Writing questions for ${h(b.dataset.genSrc)} from ${h(s.title)}.`);
  }));
  const rm = app.querySelector('#remove');
  if (rm) action(rm, async () => {
    if (!confirm(`Remove "${s.title}" and its saved files?`)) return;
    await api.removeSource(id);
    go('library.html');
  });
  action(app.querySelector('#show-text'), async () => {
    const box = app.querySelector('#text-box');
    if (box.innerHTML) { box.innerHTML = ''; return; }
    const files = [s.text, ...s.files.filter(f => f !== s.text)].filter(f => !/\.(pdf|json|html?)$/.test(f));
    const load = async f => {
      const t = await api.sourceText(id, f);
      box.querySelector('pre').textContent = t.text ?? '';
      box.querySelector('.trunc').textContent = t.truncated ? `Showing the first 200 KB of ${Math.round(t.length / 1024)} KB.` : '';
    };
    box.innerHTML = `<div class="row" style="margin-top:12px">${files.length > 1 ? `<select id="t-file">${files.slice(0, 500).map(f => `<option>${h(f)}</option>`).join('')}</select>` : ''}
      ${s.files.filter(f => f.endsWith('.pdf')).map(f => `<a class="btn small" target="_blank" href="/api/sources/${encodeURIComponent(id)}/file?file=${encodeURIComponent(f)}">Open PDF</a>`).join('')}
      <span class="small muted trunc"></span></div><pre class="log" style="margin-top:8px;max-height:480px"></pre>`;
    box.querySelector('#t-file')?.addEventListener('change', e => load(e.target.value));
    if (files.length) await load(files[0]);
    else box.querySelector('pre').textContent = 'This source is a PDF without extracted text; Claude reads it directly.';
  });
}

// ---------------------------------------------------------------- one draft

async function renderDraft(id) {
  let d;
  try { ({ draft: d } = await api.draft(id)); }
  catch (e) { app.innerHTML = `<p><a href="library.html" data-nav>← Library</a></p><div class="banner bad">${h(e.message)}</div>`; return; }
  const source = kb.sources.find(s => s.id === d.source_id);
  const ids = d.source_ids ?? [d.source_id];
  const srcTitle = sid => kb.sources.find(x => x.id === sid)?.title ?? sid;
  const multi = ids.length > 1;
  const open = d.status === 'pending';
  const revising = busy(j => j.kind === 'ingest' && j.params.revise === id);
  const fresh = d.concepts.filter(c => c.status === 'new'), merged = d.concepts.filter(c => c.status === 'merge');
  const title = cid => d.concepts.find(c => c.id === cid)?.title ?? kb.concepts.find(c => c.id === cid)?.title ?? cid;
  const topicOf = cid => d.concepts.find(c => c.id === cid)?.topic ?? kb.concepts.find(c => c.id === cid)?.topic;
  const rel = c => (c.added_related ?? c.related).map(r => `<span class="chip" title="${h(r)}${topicOf(r) !== c.topic ? ` (${h(topicOf(r) ?? '?')})` : ''}">${topicOf(r) !== c.topic ? '↔ ' : ''}${h(title(r))}</span>`).join(' ');
  app.innerHTML = `
    <p><a href="${source ? `?source=${encodeURIComponent(source.id)}` : 'library.html'}" data-nav>← ${h(source?.title ?? 'Library')}</a></p>
    <section class="card">
      <div class="row"><h1 style="margin:0">Draft: ${h(multi ? `${ids.length} sources` : source?.title ?? d.source_id)}</h1><span class="chip ${open ? 'pending' : d.status === 'approved' ? 'good' : ''}">${h(d.status)}</span></div>
      <p class="small muted" style="margin-top:6px">${d.topic_mode === 'auto' ? 'Topics chosen by Claude' : 'Topic'}: ${(d.topics?.length ? d.topics : [{ topic: d.topic, status: 'existing' }]).map(t =>
        `<b>${h(t.topic)}</b>${t.status === 'new' ? ' <span class="chip pending">new topic</span>' : ''}`).join(', ')} · ${h(d.focus ?? 'whole source')} · ${timeAgo(d.created)}${d.model ? ` · ${h(d.model)}` : ''}${d.revision_of ? ' · revised draft' : ''}</p>
      ${multi ? `<p class="small">Sources: ${ids.map(sid => `<a href="?source=${encodeURIComponent(sid)}" data-nav>${h(srcTitle(sid))}</a>`).join(' · ')}</p>` : ''}
      <p>${h(d.summary)}</p>
      ${d.remaining ? `<p class="small"><b>Not covered yet:</b> ${h(d.remaining)}</p>` : ''}
      ${d.errors.length ? `<div class="banner bad small"><b>${plural(d.errors.length, 'problem')} to fix before this can be approved.</b> Ask Claude to revise, mentioning anything else you want changed.<ul>${d.errors.map(e => `<li>${h(e)}</li>`).join('')}</ul></div>` : ''}
      ${d.warnings.length ? `<div class="banner warn small"><details><summary>${plural(d.warnings.length, 'warning')}</summary><ul>${d.warnings.map(e => `<li>${h(e)}</li>`).join('')}</ul></details></div>` : ''}
    </section>
    <section class="card"><h2>New concepts</h2>
      ${fresh.length ? `<p class="small muted">Untick any you don't want; their headings stay in the notes. ↔ marks a link to another topic.</p>
      <table class="plain"><thead><tr><th></th><th>Concept</th>${multi ? '<th>From</th>' : ''}<th>Related</th></tr></thead><tbody>
      ${fresh.map(c => `<tr><td><input type="checkbox" class="keep" value="${h(c.id)}" checked ${open ? '' : 'disabled'} aria-label="Keep ${h(c.title)}"></td>
        <td><b>${h(c.title)}</b><div class="small muted"><code>${h(c.id)}</code> · <a href="#note-${h(c.note.split('#')[0])}">${h(c.note.replace(/^notes\//, ''))}</a></div></td>
        ${multi ? `<td class="small">${(c.sources ?? []).map(sid => `<span class="chip">${h(srcTitle(sid))}</span>`).join(' ')}</td>` : ''}
        <td class="small">${rel(c) || '<span class="muted">none</span>'}</td></tr>`).join('')}</tbody></table>` : '<p class="muted small">None.</p>'}
      ${merged.length ? `<h3 style="margin-top:16px">Links added to existing concepts</h3><table class="plain small"><tbody>${merged.map(c => `<tr><td>${h(c.title)} <code>${h(c.id)}</code></td><td>${rel(c)}${c.added_sources?.length ? ` now also cites ${c.added_sources.map(sid => `<span class="chip">${h(srcTitle(sid))}</span>`).join(' ')}` : ''}</td></tr>`).join('')}</tbody></table>` : ''}
    </section>
    ${d.notes.map(n => `<section class="card" id="note-${h(n.path)}"><div class="row"><h2 style="margin:0"><code>${h(n.path)}</code></h2><span class="chip ${n.status === 'new' ? 'good' : 'pending'}">${n.status === 'new' ? 'new note' : 'updates existing note'}</span></div>
      <details ${d.notes.length === 1 ? 'open' : ''} style="margin-top:8px"><summary class="small muted" style="cursor:pointer">Show note</summary><div class="prose" style="margin-top:8px">${renderMarkdown(n.content).html}</div></details></section>`).join('')}
    ${open ? `<section class="card"><h2>Decide</h2>
      <div class="row"><button class="primary" id="approve" ${d.errors.length ? 'disabled' : ''}>Approve and add</button>
        <label class="small">then generate <input type="number" id="gen-n" min="0" max="100" value="${kb.config.ingest?.generate_after ?? 15}" style="width:70px"> questions</label>
        <span class="spacer"></span><button class="ghost" id="discard">Discard</button></div>
      <div class="form-grid" style="margin-top:16px"><label for="feedback">Revise</label><textarea id="feedback" rows="3" placeholder="What should change? e.g. &quot;Split the rebase concept in two&quot;, &quot;Link to dns.ttl&quot;, &quot;Put this under tools/remote-access&quot;"></textarea></div>
      <div class="row" style="margin-top:8px"><span class="spacer"></span><button id="revise" ${revising ? 'disabled' : ''}>${revising ? 'Revising…' : 'Ask Claude to revise'}</button></div>
    </section>` : ''}`;
  if (!open) return;
  action(app.querySelector('#approve'), async () => {
    const exclude = [...app.querySelectorAll('.keep')].filter(x => !x.checked).map(x => x.value);
    const n = Number(app.querySelector('#gen-n').value) || 0;
    const res = await api.approve(id, { exclude, generate: n });
    toast(`✓ Added ${plural(res.new_concepts.length, 'concept')}${res.jobs.length ? `; writing ${n} questions` : ''}.`, 'good');
    go(`library.html?source=${encodeURIComponent(d.source_id)}`);
  });
  action(app.querySelector('#discard'), async () => {
    if (!confirm('Discard this draft?')) return;
    await api.discard(id);
    go(`library.html?source=${encodeURIComponent(d.source_id)}`);
  });
  action(app.querySelector('#revise'), async () => {
    await api.revise(id, app.querySelector('#feedback').value.trim());
    toast('Claude is revising the draft. You\'ll get a link when the new version is ready.');
    renderDraft(id);
  });
}
