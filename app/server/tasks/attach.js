// Attachments from the ask bar: fetch them, read them in one call that also writes the questions
// (ingest.js), add the result when nothing looks off, and undo it on request.
import { approveDraft, draftPath, listDrafts } from '../drafts.js';
import { acquire } from '../sources/acquire.js';
import { isoLocal } from '../../core/util.js';
import { appendNewQuestions, checkQuestions } from './generate.js';

/** The source kind a web address is best fetched as. */
export function attachmentKind(url) {
  const { hostname: h, pathname } = new URL(url);
  if (/(^|\.)wikipedia\.org$/.test(h) && pathname.startsWith('/wiki/')) return 'wikipedia';
  if (/^((www|m)\.)?youtube\.com$|^youtu\.be$/.test(h)) return 'youtube';
  if (h === 'github.com' && /^\/[\w.-]+\/[\w.-]+(\/tree\/.+)?\/?$/.test(pathname)) return 'github';
  return 'web';
}

/** params: { items: [acquire params], attach } -> result.source_ids, which the `study` job reads. */
export async function attach(ctx, env) {
  const ids = [];
  for (const params of ctx.params.items) ids.push((await acquire({ ...ctx, params }, env)).result.source_id);
  return { summary: `Saved ${ids.join(', ')}`, result: { source_ids: ids } };
}

const archive = (store, ids) => store.updateFocus(d => {
  d.concepts ??= {};
  for (const id of ids) d.concepts[id] = { archived: isoLocal().slice(0, 10) };
  return d;
});

/**
 * Approve a draft and add the questions that came with it, if any. Material attached "just this
 * once" is archived straight away: it stays out of daily review but can still be quizzed by name.
 * Returns approveDraft's result plus `concepts` (all it is about, for a quiz) and `questions` (ids).
 */
export async function applyDraft(store, id, { exclude = [], log = () => {} } = {}) {
  const out = await approveDraft(store, id, { exclude });
  const { output, attach: a } = out.draft;
  const snap = await store.snapshot({ fresh: true });
  const concepts = [...new Set((output.concepts ?? []).map(c => snap.index.resolve(c.id)).filter(Boolean))];
  let questions = [];
  if (output.questions?.length) {
    const { accepted, rejected } = await checkQuestions(output.questions, snap, { ids: new Set(concepts), style: output.style });
    for (const [i, why] of rejected) log(`rejected question #${i}: ${why}`);
    await appendNewQuestions(store, accepted);
    questions = accepted.map(x => x.q.id);
  }
  if (a?.once && out.newConcepts.length) await archive(store, out.newConcepts);
  return { ...out, concepts, questions };
}

/**
 * Take an attachment out of study: archive the concepts it added and retire their questions.
 * Notes and concepts stay, because answers already in the log refer to them.
 */
export async function undoAttachment(store, attachId) {
  const drafts = [];
  for (const { id } of await listDrafts(store)) {
    const d = await store.repo.readJSON(draftPath(id));
    if (d.attach?.id === attachId) drafts.push(d);
  }
  if (!drafts.length) return null;
  const added = new Set(drafts.filter(d => d.status === 'approved').flatMap(d => d.concepts.filter(c => c.status === 'new' && !d.excluded?.includes(c.id)).map(c => c.id)));
  const snap = await store.snapshot({ fresh: true });
  const retire = snap.questions.filter(q => !snap.state.questions[q.id]?.retired && q.concepts.every(c => added.has(snap.index.resolve(c))));
  if (added.size) await archive(store, added);
  if (retire.length) await store.appendEvents(retire.map(q => ({ type: 'retire', question_id: q.id, replaced_by: null })));
  return { concepts: added.size, questions: retire.length };
}
