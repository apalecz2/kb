// Grades every pending attempt with as few `claude -p` calls as possible (one per chunk_size
// attempts). Claude reports which key points were hit; the score is computed here, never by the model.
import { validate, checkQuestion } from '../../core/schema.js';
import { rubricOf, FULL } from '../../core/grade.js';
import { normalizeAnswer, isoLocal } from '../../core/util.js';
import { loadPrompt, loadSchemas } from '../store.js';
import { appendNewQuestions } from './generate.js';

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
          points_partial: { type: 'array', items: { type: 'integer' } },
          rubric_issue: { type: 'string' },
          missed: { type: 'array', items: { type: 'object', required: ['index', 'note'], properties: { index: { type: 'integer' }, note: { type: 'string' } } } },
          comment: { type: 'string' },
          drills: {
            type: 'array',
            items: {
              type: 'object', required: ['index', 'type', 'prompt', 'explanation'],
              properties: {
                index: { type: 'integer' }, type: { type: 'string', enum: ['short', 'cloze'] }, prompt: { type: 'string' },
                explanation: { type: 'string' }, key_points: { type: 'array', items: { type: 'string' } },
                model_answer: { type: 'string' }, text: { type: 'string' }, accept: { type: 'array', items: { type: 'string' } },
              },
            },
          },
        },
      },
    },
  },
};

/** Long answers get follow-up questions for missed points unless config.long_answer.drills is false. */
const wantsDrills = (q, config) => q.type === 'long' && config.long_answer?.drills !== false;

/** Key point indices of a question that already have a follow-up still to be answered correctly. */
export function openDrillPoints(snap, questionId) {
  return snap.questions
    .filter(d => d.drill_of?.question_id === questionId && !snap.state.questions[d.id]?.retired && !(snap.state.questions[d.id]?.last_score >= FULL))
    .map(d => d.drill_of.point);
}

/** Turn Claude's follow-ups for one graded attempt into validated questions. */
function buildDrills(r, q, snap, schemas, seen) {
  const rubric = rubricOf(q);
  const missed = new Set(rubric.map((_, i) => i).filter(i => !r.points_hit.includes(i) && !(r.points_partial ?? []).includes(i)));
  const taken = new Set(openDrillPoints(snap, q.id));
  const out = [], rejected = [];
  for (const d of r.drills ?? []) {
    if (!missed.has(d.index) || taken.has(d.index)) continue;
    const kp = rubric[d.index];
    const dq = {
      v: 1, id: 'q-0000', type: d.type, concepts: [kp.concept], difficulty: d.type === 'cloze' ? 1 : 2,
      prompt: d.prompt?.trim() || 'Fill in the blank.', explanation: d.explanation?.trim(), source: q.source,
      ...(q.sources ? { sources: q.sources } : {}), created: isoLocal().slice(0, 10), generator: 'claude-review',
      drill_of: { question_id: q.id, point: d.index },
    };
    if (d.type === 'short') Object.assign(dq, { key_points: (d.key_points ?? []).map(p => ({ point: String(p), concept: kp.concept })), model_answer: d.model_answer?.trim() });
    else Object.assign(dq, { text: d.text, accept: d.accept });
    const key = normalizeAnswer(d.type === 'cloze' ? d.text : dq.prompt);
    const errs = [...validate(schemas.question, dq)];
    if (!errs.length) errs.push(...checkQuestion(dq, snap.index));
    if (seen.has(key)) errs.push('duplicates an existing question');
    if (errs.length) { rejected.push(`follow-up for ${q.id} point ${d.index}: ${errs.join('; ')}`); continue; }
    seen.add(key);
    taken.add(d.index);
    out.push({ q: dq });
  }
  return { drills: out, rejected };
}

/** Pending attempts with their raw events and questions. */
export function pendingAttempts(snap) {
  const raw = new Map(snap.events.filter(e => e.type === 'attempt').map(e => [e.id, e]));
  return snap.attempts.filter(a => a.status === 'pending')
    .map(a => ({ attempt: raw.get(a.id), question: snap.qById.get(a.question_id) }))
    .filter(x => x.attempt && x.question);
}

export function reviewItem(a, q, opts = {}) {
  const item = {
    attempt_id: a.id,
    type: q.type,
    question: q.type === 'cloze' ? q.text : q.prompt,
    key_points: rubricOf(q).map((kp, i) => ({ index: i, point: kp.point })),
    response: a.response,
    self_points_ticked: a.self_points ?? (a.self_correct ? [0] : []),
  };
  if (opts.followUps) Object.assign(item, { follow_ups: true, has_follow_up: opts.hasFollowUp ?? [] });
  if (opts.dispute) item.dispute = opts.dispute; // { note, previous: { points_hit, points_partial, missed_notes } }
  if (q.type === 'cloze') item.accepted_answers = q.accept;
  if (q.model_answer) item.model_answer = q.model_answer;
  return item;
}

export function checkResult(r, q) {
  const n = rubricOf(q).length;
  const errs = validate(REVIEW_OUT.properties.results.items, r);
  if (errs.length) return errs;
  const hits = r.points_hit, partial = r.points_partial ?? [];
  if (hits.some(i => i < 0 || i >= n)) errs.push(`points_hit out of range 0..${n - 1}: ${hits}`);
  if (partial.some(i => i < 0 || i >= n)) errs.push(`points_partial out of range 0..${n - 1}: ${partial}`);
  if (new Set(hits).size !== hits.length || new Set(partial).size !== partial.length) errs.push('duplicate indices');
  if (partial.some(i => hits.includes(i))) errs.push('a point is both hit and partial');
  for (const m of r.missed) {
    if (m.index < 0 || m.index >= n || hits.includes(m.index)) errs.push(`missed index ${m.index} invalid`);
    if (!m.note.trim()) errs.push('missed note is empty');
  }
  if (q.type === 'long' && !r.comment.trim()) errs.push('long answer needs a comment');
  return errs;
}

/** The latest review of each attempt. */
function latestReviews(snap) {
  const out = new Map();
  for (const e of snap.events) if (e.type === 'review' && (!out.has(e.attempt_id) || e.ts >= out.get(e.attempt_id).ts)) out.set(e.attempt_id, e);
  return out;
}

/**
 * Attempts to grade. Default: everything pending. params.attempt_ids: these attempts again
 * (disputes, with params.disputes = { attempt_id: note }). params.since: every written answer
 * since that time again, under the current rules.
 */
function attemptsToGrade(snap, params) {
  if (!params.attempt_ids && !params.since) return pendingAttempts(snap);
  const qOf = id => snap.qById.get(id);
  const ids = params.attempt_ids ? new Set(params.attempt_ids) : null;
  return snap.events
    .filter(e => e.type === 'attempt' && e.needs_review && (ids ? ids.has(e.id) : e.ts >= params.since) && qOf(e.question_id))
    .map(e => ({ attempt: e, question: qOf(e.question_id) }));
}

/**
 * @param ctx   job context (log, progress, signal, cost, params)
 * @param env   { store, claude }
 * @param opts  { dryRun }
 */
export async function review(ctx, { store, claude }, { dryRun = false } = {}) {
  const snap = await store.snapshot({ fresh: true });
  const params = ctx.params ?? {};
  const again = !!(params.attempt_ids || params.since); // re-grading answers that already have a grade
  const disputes = params.disputes ?? {};
  const previous = latestReviews(snap);
  const pending = attemptsToGrade(snap, params);
  if (!pending.length) return { summary: again ? 'No written answers to re-grade' : 'Nothing pending review', result: { reviewed: 0, pending: 0 } };
  const chunk = snap.config.review?.chunk_size ?? 40;
  const model = snap.config.review?.model ?? null;
  const template = await loadPrompt('review');
  const disputeOf = id => {
    if (!(id in disputes)) return null;
    const p = previous.get(id);
    return { note: disputes[id] || '(no note)', previous: p ? { points_hit: p.points_hit, points_partial: p.points_partial ?? [], missed_notes: p.missed_notes ?? [] } : null };
  };
  const build = items => template.replace('{{ATTEMPTS}}', JSON.stringify(items.map(x => reviewItem(x.attempt, x.question, {
    ...(wantsDrills(x.question, snap.config) ? { followUps: true, hasFollowUp: openDrillPoints(snap, x.question.id) } : {}),
    dispute: disputeOf(x.attempt.id),
  })), null, 2));
  const flagged = new Set();
  const schemas = await loadSchemas();
  const seen = new Set(snap.rawPool.map(q => normalizeAnswer(q.type === 'cloze' ? q.text : q.prompt)));
  let drillCount = 0;
  const chunks = [];
  for (let i = 0; i < pending.length; i += chunk) chunks.push(pending.slice(i, i + chunk));
  ctx.log(`${pending.length} attempt(s) to ${again ? 're-grade' : 'grade'}, ${chunks.length} claude -p call(s)`);
  if (dryRun) return { summary: 'Dry run', result: { prompts: chunks.map(build) } };

  let written = 0, still = 0, usedModel = null, lastError = null;
  for (const [ci, items] of chunks.entries()) {
    const todo = new Map(items.map(x => [x.attempt.id, x]));
    for (const tryNo of [1, 2]) { // on invalid output, retry once
      if (!todo.size) break;
      ctx.progress(`Grading ${todo.size} answer${todo.size > 1 ? 's' : ''}${chunks.length > 1 ? ` (batch ${ci + 1}/${chunks.length})` : ''}${tryNo === 2 ? ', retry' : ''}`);
      let out;
      try {
        out = await claude({ prompt: build([...todo.values()]), schema: REVIEW_OUT, cwd: store.repo.root, tools: [], model, signal: ctx.signal });
      } catch (e) {
        if (e.cancelled || e.rateLimited || e.signedOut) throw e; // a usage limit pauses the job instead
        lastError = e.message;
        ctx.log(`claude -p failed: ${e.message}`);
        continue;
      }
      ctx.cost(out.cost_usd, out.tokens);
      usedModel = out.model;
      const events = [], drills = [], flags = [];
      const seenIds = new Set();
      for (const r of out.payload?.results ?? []) {
        const x = todo.get(r?.attempt_id);
        if (!x || seenIds.has(r.attempt_id)) { ctx.log(`ignoring result for unexpected or duplicate attempt ${r?.attempt_id}`); continue; }
        seenIds.add(r.attempt_id);
        const errs = checkResult(r, x.question);
        if (errs.length) { ctx.log(`invalid result for ${r.attempt_id}: ${errs.join('; ')}`); continue; }
        const hits = [...new Set(r.points_hit)].sort((a, b) => a - b);
        const partial = [...new Set(r.points_partial ?? [])].sort((a, b) => a - b);
        const total = rubricOf(x.question).length;
        const issue = String(r.rubric_issue ?? '').trim();
        events.push({
          type: 'review', attempt_id: r.attempt_id, points_hit: hits,
          ...(partial.length ? { points_partial: partial } : {}),
          // Computed here, never by the model. A partial point counts half.
          score: total ? Math.round(((hits.length + partial.length / 2) / total) * 10000) / 10000 : 0,
          comment: r.comment.trim(),
          missed_notes: r.missed.map(m => ({ index: m.index, note: m.note.trim() })),
          model: out.model,
          ...(again ? { regrade: true } : {}),
          ...(r.attempt_id in disputes ? { dispute: disputes[r.attempt_id] || '' } : {}),
          ...(issue ? { rubric_issue: issue } : {}),
        });
        // A flawed rubric gets the question flagged, so the next generate run rewrites it.
        const qid = x.question.id;
        if (issue && !snap.state.questions[qid]?.flagged && !flagged.has(qid)) {
          flagged.add(qid);
          flags.push({ type: 'flag', question_id: qid, reason: 'other', note: `Rubric: ${issue}`.slice(0, 1000) });
        }
        if (wantsDrills(x.question, snap.config)) {
          const b = buildDrills(r, x.question, snap, schemas, seen);
          drills.push(...b.drills.map(d => ({ ...d, attempt_id: r.attempt_id })));
          for (const msg of b.rejected) ctx.log(`skipped ${msg}`);
        }
        todo.delete(r.attempt_id);
      }
      // A CLI run may have graded some of these meanwhile; write only what is still pending.
      // A re-grade adds a newer review on purpose: the latest one counts.
      await store.repo.transaction(async () => {
        const fresh = new Set(pendingAttempts(await store.snapshot({ fresh: true })).map(x => x.attempt.id));
        const keep = again ? events : events.filter(e => fresh.has(e.attempt_id));
        await store.appendEvents([...keep, ...flags]);
        if (flags.length) ctx.log(`flagged ${flags.length} question(s) with a flawed rubric for rewriting`);
        written += keep.length;
        const ok = new Set(keep.map(e => e.attempt_id));
        // Follow-ups only for answers whose review was written.
        const mine = drills.filter(d => ok.has(d.attempt_id)).map(d => ({ q: d.q }));
        await appendNewQuestions(store, mine);
        drillCount += mine.length;
      });
      ctx.log(`wrote ${events.length} review(s)`);
    }
    still += todo.size;
  }
  const summary = `${again ? 'Re-graded' : 'Graded'} ${written} answer${written === 1 ? '' : 's'}${flagged.size ? `, flagged ${flagged.size} unfair rubric${flagged.size === 1 ? '' : 's'}` : ''}${drillCount ? `, added ${drillCount} follow-up question${drillCount === 1 ? '' : 's'} for missed points` : ''}${still ? `, ${still} still pending` : ''}`;
  if (!written && still) throw new Error(`${summary}. ${lastError ?? 'Claude\'s replies were unusable; see the log.'}`);
  return { summary, result: { reviewed: written, pending: still, drills: drillCount, model: usedModel } };
}
