// The grade resolution rule, the score-to-rating mapping, and how an answer becomes an attempt. Pure.
import { Rating } from './vendor/ts-fsrs.mjs';
import { normalizeAnswer } from './util.js';

export const FULL = 0.999;
export const MISS = 0.5;

/** Exact (normalised) cloze match. */
export function clozeMatches(question, response) {
  const r = normalizeAnswer(response);
  return r.length > 0 && question.accept.some(a => normalizeAnswer(a) === r);
}

/** Key points used for grading. A cloze has one implicit point: the blank. */
export function rubricOf(question) {
  if (question.key_points) return question.key_points;
  if (question.type === 'cloze') return [{ point: `The blank is "${question.accept[0]}"`, concept: question.concepts[0] }];
  return [];
}

export function resultClass(score) {
  if (score < MISS) return 'miss';
  if (score < FULL) return 'partial';
  return 'full';
}

/** Score + confidence -> FSRS rating, per the table in the design. */
export function ratingFor(score, confidence) {
  const r = resultClass(score);
  if (r === 'miss') return Rating.Again;
  if (r === 'partial') return Rating.Hard;
  return confidence >= 3 ? Rating.Easy : confidence === 2 ? Rating.Good : Rating.Hard;
}

function scoreFromPoints(rubric, hits, concept) {
  const idx = rubric.map((kp, i) => [kp, i]).filter(([kp]) => concept == null || kp.concept === concept);
  if (idx.length === 0) return null;
  const hit = new Set(hits);
  return idx.filter(([, i]) => hit.has(i)).length / idx.length;
}

/** Self-grade score for an attempt (what I claimed). */
export function selfScore(attempt, question) {
  if (Array.isArray(attempt.self_points)) return scoreFromPoints(rubricOf(question), attempt.self_points) ?? 0;
  if (attempt.self_correct != null) return attempt.self_correct ? 1 : 0;
  return attempt.auto_correct ? 1 : 0;
}

/**
 * Resolve the grade of one attempt.
 * Rule 1: mc, and cloze with an exact match: the auto grade is final.
 * Rule 2: anything with needs_review: the review's score is final once it exists;
 *         until then the self-grade is provisional and the attempt is pending.
 * Returns { score, status: 'final'|'pending', source: 'auto'|'self'|'review', hits, perConcept }.
 */
export function resolveGrade(attempt, question, review) {
  const rubric = rubricOf(question);
  let score, status, source, hits = null;
  if (!attempt.needs_review) {
    score = attempt.auto_correct ? 1 : 0;
    status = 'final';
    source = 'auto';
  } else if (review) {
    hits = review.points_hit;
    score = review.score;
    status = 'final';
    source = 'review';
  } else {
    if (Array.isArray(attempt.self_points)) hits = attempt.self_points;
    else if (attempt.self_correct) hits = [0];
    score = selfScore(attempt, question);
    status = 'pending';
    source = 'self';
  }
  const perConcept = {};
  for (const c of question.concepts) {
    const s = hits && question.key_points ? scoreFromPoints(rubric, hits, c) : null;
    perConcept[c] = s ?? score;
  }
  return { score, status, source, hits, perConcept };
}

/**
 * Turn what the learner did into the grading fields of an attempt event. The server calls this so
 * auto grades never depend on the browser. input: { response, self_points?, claim_correct? }.
 * Throws on input that doesn't fit the question.
 */
export function attemptFields(question, input) {
  const { response } = input;
  if (question.type === 'mc') {
    if (!Number.isInteger(response) || response < 0 || response >= question.options.length) throw new Error('mc response must be an option index');
    return { response, auto_correct: response === question.answer, needs_review: false };
  }
  if (typeof response !== 'string' || !response.trim()) throw new Error('response must be non-empty text');
  if (question.type === 'cloze') {
    if (clozeMatches(question, response)) return { response, auto_correct: true, needs_review: false };
    // A mismatch the learner says is right goes to Claude review.
    return input.claim_correct
      ? { response, auto_correct: false, self_correct: true, needs_review: true }
      : { response, auto_correct: false, needs_review: false };
  }
  const n = rubricOf(question).length;
  const pts = [...new Set(input.self_points ?? [])];
  if (pts.some(i => !Number.isInteger(i) || i < 0 || i >= n)) throw new Error(`self_points must be indices 0..${n - 1}`);
  return { response, self_points: pts.sort((a, b) => a - b), needs_review: true };
}
