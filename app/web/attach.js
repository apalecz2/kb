// Attachments on the Study page: files, links or pasted text that Claude reads into notes and
// questions, and the cards that follow them until they are ready to study.
import { api, upload } from './api.js';
import { icon, escapeHtml as h, action, toast, plural, localGet, localSet } from './common.js';

const URL_RE = /https?:\/\/[^\s<>"]+[^\s<>".,;:!?)]/g;
const LONG_PASTE = 1500; // characters: longer pastes become an attachment
const SHOWN_HOURS = 24;
const DONE = 'kb.attachmentsClosed';

/** Wire the ask form for attaching. Returns take(text): what was attached, and the words left over. */
export function attachInput(form) {
  const items = [];
  const box = form.querySelector('#attached'), text = form.querySelector('#ask-text'), file = form.querySelector('#ask-file');
  const draw = () => {
    box.classList.toggle('hidden', !items.length);
    box.innerHTML = items.length ? `${items.map((x, i) => `<span class="chip">${h(x.name)} <button type="button" class="link" data-drop="${i}" aria-label="Remove ${h(x.name)}">${icon('x')}</button></span>`).join(' ')}
      <label class="small check"><input type="checkbox" id="ask-once"${once ? ' checked' : ''}> Just this once, keep it out of daily review</label>` : '';
    form.querySelector('#ask-go').textContent = items.length ? 'Read and quiz me' : 'Plan a quiz';
  };
  let once = false;
  const add = x => { if (items.length >= 5) return toast('At most 5 attachments at once.', 'bad'); items.push(x); draw(); };
  box.addEventListener('change', e => { if (e.target.id === 'ask-once') once = e.target.checked; });
  box.addEventListener('click', e => { const i = e.target.closest('[data-drop]')?.dataset.drop; if (i != null) { items.splice(Number(i), 1); draw(); text.focus(); } });
  form.querySelector('#ask-attach').addEventListener('click', () => file.click());
  file.addEventListener('change', () => { for (const f of file.files) add({ name: f.name, file: f }); file.value = ''; });
  text.addEventListener('paste', e => {
    const files = [...e.clipboardData.files], pasted = e.clipboardData.getData('text/plain').trim();
    if (files.length) { e.preventDefault(); files.forEach(f => add({ name: f.name, file: f })); }
    else if (/^https?:\/\/\S+$/.test(pasted)) { e.preventDefault(); add({ name: pasted, url: pasted }); }
    else if (pasted.length > LONG_PASTE) { e.preventDefault(); add({ name: `Pasted text (${pasted.split(/\s+/).length} words)`, text: pasted }); }
  });
  const area = form.querySelector('.ask-box');
  area.addEventListener('dragover', e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); area.classList.add('drop'); } });
  area.addEventListener('dragleave', () => area.classList.remove('drop'));
  area.addEventListener('drop', e => { e.preventDefault(); area.classList.remove('drop'); for (const f of e.dataTransfer.files) add({ name: f.name, file: f }); });
  return {
    /** Send what is attached, links typed in the text included. Returns the attachment's id, or null if there is none. */
    async send(words) {
      const all = [...items, ...(words.match(URL_RE) ?? []).map(url => ({ url }))];
      if (!all.length) return null;
      const send = [];
      for (const x of all) send.push(x.file ? { upload: (await upload(x.file)).upload } : x.url ? { url: x.url } : { text: x.text });
      const { id } = await api.attach({ items: send, request: words.replace(URL_RE, '').trim(), once });
      items.length = 0; once = false; draw();
      return id;
    },
  };
}

/** Recent attachments from the job list, newest first: { id, fetch, study, rest, status }. */
function recent(jobs) {
  const closed = new Set(localGet(DONE, []));
  const by = new Map();
  for (const j of jobs) { // newest first
    const id = j.params?.attach?.id;
    if (!id || closed.has(id) || Date.now() - Date.parse(j.created) > SHOWN_HOURS * 3600e3) continue;
    const a = by.get(id) ?? by.set(id, { id }).get(id);
    a[{ attach: 'fetch', study: 'study', ingest: 'rest' }[j.kind]] ??= j;
  }
  return [...by.values()];
}

const close = id => localSet(DONE, [...localGet(DONE, []), id].slice(-50));
const busy = j => ['queued', 'running'].includes(j?.status);

/** The quiz an attachment is ready for. */
function quizOf(a, size) {
  const r = a.study.result, more = a.rest?.result;
  const n = r.questions + (more?.questions ?? 0); // what was written for it is enough
  return { title: r.title, reason: null, scope: 'all', size: n ? Math.min(size, n) : size, mix: 'balanced', request: a.study.params.attach.request,
    filters: { concepts: [...new Set([...r.concepts, ...(more?.concepts ?? [])])], style: r.style === 'learn' ? 'learn' : 'interview' } };
}

/**
 * Show recent attachments in `box`. `onQuiz(quiz)` puts one on the quiz card. `mine` is the id just
 * sent from this page: its quiz is shown as soon as it is ready. Returns true once that has happened.
 */
export async function showAttachments(box, { onQuiz, size, mine }) {
  const { jobs } = await api.jobs();
  if (!box.isConnected) return false;
  const list = recent(jobs);
  box.innerHTML = list.map(a => {
    const j = a.study ?? a.fetch, r = a.study?.result;
    let body;
    if (!j) return '';
    if (busy(j) || (!a.study && j.status === 'done')) body = `<span class="spinner"></span> ${h(a.study ? 'Reading it and writing questions. This takes a few minutes; start something below meanwhile.' : 'Fetching it…')}${j.progress?.startsWith('Waiting') ? ` ${h(j.progress)}.` : ''}`;
    else if (j.status !== 'done') body = `${j.status === 'cancelled' ? 'Cancelled.' : `That didn't work: ${h(j.error)}`} <button class="small" data-act="close">Dismiss</button>`;
    else if (!r.approved) body = `<p>Claude's notes are ready, but something looks off, so they aren't added yet:</p><ul class="small">${r.check.map(c => `<li>${h(c)}</li>`).join('')}</ul>
      <div class="row">${r.errors ? '' : '<button class="primary small" data-act="approve">Use them anyway</button>'}<a class="btn small" href="library.html?draft=${encodeURIComponent(r.draft_id)}">Read them first</a><button class="ghost small" data-act="close">Dismiss</button></div>`;
    else body = `${r.new_concepts ? `${plural(r.new_concepts, 'new concept')} and ${plural(r.questions, 'question')} added.` : `Your notes already cover this. ${r.questions ? `${plural(r.questions, 'question')} added.` : ''}`}
      ${busy(a.rest) ? 'Claude is still reading the rest.' : a.rest?.result?.approved ? `Then ${plural(a.rest.result.new_concepts, 'more concept')} from the rest.` : a.rest?.result ? `<a href="library.html?draft=${encodeURIComponent(a.rest.result.draft_id)}">The rest needs a look.</a>` : ''}
      <div class="row"><button class="small" data-act="quiz">Quiz me on it</button><a class="btn small" href="library.html?source=${encodeURIComponent(r.source_ids[0])}">See the notes</a>${r.new_concepts ? '<button class="ghost small" data-act="undo">Undo</button>' : ''}<button class="ghost small" data-act="close">Dismiss</button></div>`;
    const name = r?.title ?? a.fetch?.params.items.map(x => x.upload?.name ?? x.url ?? 'Pasted text').join(', ') ?? j.title;
    return `<section class="card attachment" data-id="${h(a.id)}"><h2>${h(name)}</h2><div class="small">${body}</div></section>`;
  }).join('');
  for (const a of list) {
    const card = box.querySelector(`[data-id="${CSS.escape(a.id)}"]`);
    const again = () => showAttachments(box, { onQuiz, size, mine: null });
    const act = (name, fn) => { const b = card?.querySelector(`[data-act=${name}]`); if (b) action(b, fn); };
    act('close', () => { close(a.id); return again(); });
    act('quiz', () => onQuiz(quizOf(a, size)));
    act('approve', async () => {
      const r = await api.approve(a.study.result.draft_id, {});
      close(a.id);
      toast(`Added ${plural(r.new_concepts.length, 'concept')}.`, 'good');
      onQuiz(quizOf({ ...a, study: { ...a.study, result: { ...a.study.result, concepts: r.concepts } } }, size));
      return again();
    });
    act('undo', async () => {
      const r = await api.undoAttachment(a.id);
      close(a.id);
      toast(`Undone: ${plural(r.concepts, 'concept')} and ${plural(r.questions, 'question')} won't come up. The notes stay in the Library.`);
      onQuiz(null);
      return again();
    });
  }
  const ready = list.find(a => a.id === mine && a.study?.result?.approved);
  if (ready) onQuiz(quizOf(ready, size));
  return !!ready;
}
