// One tutoring turn about one missed answer. Claude gets no tools and writes nothing; the learner's
// fix is recorded separately, as a `lesson` event (POST /api/lessons).
import { MISS, rubricOf } from '../../core/grade.js';
import { sectionOf } from '../../core/markdown.js';
import { loadPrompt } from '../store.js';

export const TUTOR_OUT = {
  type: 'object', required: ['reply', 'question', 'understood'],
  properties: { reply: { type: 'string' }, question: { type: 'string' }, understood: { type: 'boolean' } },
};
export const TUTOR_ASKS = {
  explain: 'Explain the missed idea in a different, simpler way.',
  example: 'Show the missed idea with one concrete example.',
  chat: 'Reply to their latest message.',
};
/** Learner messages per missed answer; after that they say it back or leave it for later. */
export const MAX_TURNS = 6;

/** The note section a question is grounded in, without its heading. */
export function noteSection(snap, source) {
  const [path, anchor] = source.split('#');
  return sectionOf(snap.noteText.get(path) ?? '', anchor).replace(/^#+ .*\n+/, '').trim();
}

/** What the fix card needs to teach one missed answer. */
export function fixView(snap, fix) {
  const q = snap.qById.get(fix.question_id);
  const attempt = snap.events.find(e => e.id === fix.attempt_id);
  const graded = snap.attempts.find(a => a.id === fix.attempt_id);
  const review = snap.events.filter(e => e.type === 'review' && e.attempt_id === fix.attempt_id).at(-1);
  const hit = new Set(graded.hits ?? []);
  const notes = new Map((review?.missed_notes ?? []).map(n => [n.index, n.note]));
  const missed = q.key_points
    ? rubricOf(q).map((kp, i) => ({ point: kp.point, note: notes.get(i) ?? null, i })).filter(x => !hit.has(x.i)).map(({ point, note }) => ({ point, note }))
    : [];
  return { attempt_id: fix.attempt_id, session_id: attempt.session_id, ts: fix.ts, concepts: fix.concepts, stuck: fix.stuck, question: q, response: attempt.response, missed, lesson: noteSection(snap, q.source) };
}

/** params: { attempt_id, ask, turns: [{ role: 'learner'|'tutor', text }] } */
export async function tutor(ctx, { store, claude }) {
  const snap = await store.snapshot();
  const { attempt_id, ask, turns } = ctx.params;
  const a = snap.attempts.find(x => x.id === attempt_id);
  if (!a) throw new Error(`No attempt ${attempt_id}`);
  const concepts = Object.keys(a.perConcept);
  const v = fixView(snap, { attempt_id, question_id: a.question_id, ts: a.ts, concepts, stuck: false });
  const q = v.question;
  const past = concepts.flatMap(id => snap.state.concepts[id].history.filter(h => h.score < MISS && h.attempt_id !== attempt_id).slice(-3))
    .map(h => { const p = snap.qById.get(h.question_id); return p.type === 'cloze' ? p.text : p.prompt; });
  const context = {
    question: q.type === 'cloze' ? q.text : q.prompt,
    ...(q.options ? { options: q.options, correct: q.options[q.answer], chosen: q.options[v.response] } : { learner_answer: v.response }),
    ...(q.accept ? { correct: q.accept[0] } : {}),
    ...(q.model_answer ? { model_answer: q.model_answer } : {}),
    explanation: q.explanation, missed: v.missed, past_misses: [...new Set(past)],
  };
  const fields = { ASK: TUTOR_ASKS[ask], CONTEXT: JSON.stringify(context, null, 2), NOTE: v.lesson || '(none)', TURNS: JSON.stringify(turns) };
  const prompt = (await loadPrompt('tutor')).replace(/\{\{(\w+)\}\}/g, (_, k) => fields[k]);
  ctx.progress('Thinking');
  const out = await claude({ prompt, schema: TUTOR_OUT, cwd: store.repo.root, tools: [], model: snap.config.review?.model ?? null, signal: ctx.signal });
  ctx.cost(out.cost_usd, out.tokens);
  const { reply, question, understood } = out.payload;
  if (!reply?.trim()) throw new Error('The tutor sent an empty reply');
  return { summary: 'Tutor replied', result: { reply: reply.trim(), question: question?.trim() ?? '', understood: !!understood } };
}
