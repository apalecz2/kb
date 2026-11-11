// Grades every pending attempt with as few `claude -p` calls as possible (one per chunk_size
// attempts). Claude reports which key points were hit; the score is computed here, never by the model.
import { validate } from '../../core/schema.js';
import { rubricOf } from '../../core/grade.js';
import { loadPrompt } from '../store.js';

export const REVIEW_OUT = {
  type: 'object',
  required: ['results'],
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        required: ['attempt_id', 'points_hit', 'missed', 'comment'],
        properties: {
          attempt_id: { type: 'string' },
          points_hit: { type: 'array', items: { type: 'integer' } },
          missed: { type: 'array', items: { type: 'object', required: ['index', 'note'], properties: { index: { type: 'integer' }, note: { type: 'string' } } } },
          comment: { type: 'string' },
        },
      },
    },
  },
};

/** Pending attempts with their raw events and questions. */
export function pendingAttempts(snap) {
  const raw = new Map(snap.events.filter(e => e.type === 'attempt').map(e => [e.id, e]));
  return snap.attempts.filter(a => a.status === 'pending')
    .map(a => ({ attempt: raw.get(a.id), question: snap.qById.get(a.question_id) }))
    .filter(x => x.attempt && x.question);
}

export function reviewItem(a, q) {
  const item = {
    attempt_id: a.id,
    type: q.type,
    question: q.type === 'cloze' ? q.text : q.prompt,
    key_points: rubricOf(q).map((kp, i) => ({ index: i, point: kp.point })),
    response: a.response,
    self_points_ticked: a.self_points ?? (a.self_correct ? [0] : []),
  };
  if (q.type === 'cloze') item.accepted_answers = q.accept;
  if (q.model_answer) item.model_answer = q.model_answer;
  return item;
}

export function checkResult(r, q) {
  const n = rubricOf(q).length;
  const errs = validate(REVIEW_OUT.properties.results.items, r);
  if (errs.length) return errs;
  const hits = r.points_hit;
  if (hits.some(i => i < 0 || i >= n)) errs.push(`points_hit out of range 0..${n - 1}: ${hits}`);
  if (new Set(hits).size !== hits.length) errs.push('points_hit has duplicates');
  for (const m of r.missed) {
    if (m.index < 0 || m.index >= n || hits.includes(m.index)) errs.push(`missed index ${m.index} invalid`);
    if (!m.note.trim()) errs.push('missed note is empty');
  }
  if (q.type === 'long' && !r.comment.trim()) errs.push('long answer needs a comment');
  return errs;
}

/**
 * @param ctx   job context (log, progress, signal, cost)
 * @param env   { store, claude }
 * @param opts  { dryRun }
 */
export async function review(ctx, { store, claude }, { dryRun = false } = {}) {
  const snap = await store.snapshot({ fresh: true });
  const pending = pendingAttempts(snap);
  if (!pending.length) return { summary: 'Nothing pending review', result: { reviewed: 0, pending: 0 } };
  const chunk = snap.config.review?.chunk_size ?? 40;
  const model = snap.config.review?.model ?? null;
  const template = await loadPrompt('review');
  const build = items => template.replace('{{ATTEMPTS}}', JSON.stringify(items.map(x => reviewItem(x.attempt, x.question)), null, 2));
  const chunks = [];
  for (let i = 0; i < pending.length; i += chunk) chunks.push(pending.slice(i, i + chunk));
  ctx.log(`${pending.length} attempt(s) pending, ${chunks.length} claude -p call(s)`);
  if (dryRun) return { summary: 'Dry run', result: { prompts: chunks.map(build) } };

  let written = 0, still = 0, usedModel = null;
  for (const [ci, items] of chunks.entries()) {
    const todo = new Map(items.map(x => [x.attempt.id, x]));
    for (const tryNo of [1, 2]) { // on invalid output, retry once
      if (!todo.size) break;
      ctx.progress(`Grading ${todo.size} answer${todo.size > 1 ? 's' : ''}${chunks.length > 1 ? ` (batch ${ci + 1}/${chunks.length})` : ''}${tryNo === 2 ? ', retry' : ''}`);
      let out;
      try {
        out = await claude({ prompt: build([...todo.values()]), schema: REVIEW_OUT, cwd: store.repo.root, tools: [], model, signal: ctx.signal });
      } catch (e) {
        if (e.cancelled) throw e;
        ctx.log(`claude -p failed: ${e.message}`);
        continue;
      }
      ctx.cost(out.cost_usd);
      usedModel = out.model;
      const events = [];
      const seen = new Set();
      for (const r of out.payload?.results ?? []) {
        const x = todo.get(r?.attempt_id);
        if (!x || seen.has(r.attempt_id)) { ctx.log(`ignoring result for unexpected or duplicate attempt ${r?.attempt_id}`); continue; }
        seen.add(r.attempt_id);
        const errs = checkResult(r, x.question);
        if (errs.length) { ctx.log(`invalid result for ${r.attempt_id}: ${errs.join('; ')}`); continue; }
        const hits = [...new Set(r.points_hit)].sort((a, b) => a - b);
        const total = rubricOf(x.question).length;
        events.push({
          type: 'review', attempt_id: r.attempt_id, points_hit: hits,
          score: total ? Math.round((hits.length / total) * 10000) / 10000 : 0, // computed here, never by the model
          comment: r.comment.trim(),
          missed_notes: r.missed.map(m => ({ index: m.index, note: m.note.trim() })),
          model: out.model,
        });
        todo.delete(r.attempt_id);
      }
      // A CLI run may have graded some of these meanwhile; write only what is still pending.
      await store.repo.transaction(async () => {
        const fresh = new Set(pendingAttempts(await store.snapshot({ fresh: true })).map(x => x.attempt.id));
        const keep = events.filter(e => fresh.has(e.attempt_id));
        await store.appendEvents(keep);
        written += keep.length;
      });
      ctx.log(`wrote ${events.length} review(s)`);
    }
    still += todo.size;
  }
  const summary = `Graded ${written} answer${written === 1 ? '' : 's'}${still ? `, ${still} still pending` : ''}`;
  if (!written && still) throw new Error(`${summary}. Claude's replies were unusable; see the log.`);
  return { summary, result: { reviewed: written, pending: still, model: usedModel } };
}
