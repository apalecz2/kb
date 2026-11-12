// Replays the whole log into state.json and stats.json. Pure: everything is passed in.
import { resolveGrade, ratingFor, selfScore, fullAtFor, FULL } from './grade.js';
import { makeScheduler, stateName } from './scheduler.js';
import { conceptIndex } from './schema.js';
import { makeFocus } from './focus.js';
import { dayOf, isoLocal, isoWeek, addDays } from './util.js';

const byTs = (a, b) => (Date.parse(a.ts) - Date.parse(b.ts)) || (a._line ?? 0) - (b._line ?? 0);

/**
 * @param {object} p
 * @param {object} p.config      parsed config.json
 * @param {Array}  p.concepts    concepts.json .concepts
 * @param {Array}  p.questions   valid questions from pool.jsonl
 * @param {Array}  p.events      valid events from attempts.jsonl, in file order
 * @param {Date}   p.now
 * @param {object} [p.focus]   focus.json: archived content is left out of due counts
 * @returns {{ state, stats, attempts, issues }}
 */
export function replay({ config, concepts, questions, events, now = new Date(), focus: focusDoc = null }) {
  const issues = [];
  const index = conceptIndex(concepts);
  const focus = makeFocus(focusDoc, concepts);
  const qById = new Map(questions.map(q => [q.id, q]));
  const sched = makeScheduler(config);
  const today = dayOf(isoLocal(now));
  const threshold = config.streak_threshold ?? 10;
  const masteredDays = config.mastered_stability_days ?? 21;

  const sorted = events.map((e, i) => ({ ...e, _line: i })).sort(byTs);

  // Pass 1: reviews by attempt (the latest review wins), flags and retirements.
  const reviewsByAttempt = new Map();
  const attemptIds = new Set(sorted.filter(e => e.type === 'attempt').map(e => e.id));
  const qMeta = new Map(questions.map(q => [q.id, { attempts: 0, last_ts: null, last_score: null, last_status: null, flags: 0, flagged: false, retired: false, replaced_by: null }]));
  const metaOf = id => qMeta.get(id) ?? null;
  for (const e of sorted) {
    if (e.type === 'review') {
      if (!attemptIds.has(e.attempt_id)) { issues.push(`review ${e.id}: unknown attempt ${e.attempt_id}`); continue; }
      reviewsByAttempt.set(e.attempt_id, e);
    } else if (e.type === 'flag') {
      const m = metaOf(e.question_id);
      if (m) { m.flags++; if (!m.retired) m.flagged = true; }
    } else if (e.type === 'retire') {
      const m = metaOf(e.question_id);
      if (m) { m.retired = true; m.flagged = false; m.replaced_by = e.replaced_by; }
    }
  }

  // Pass 2: resolve every attempt and build per-concept rating histories.
  const history = new Map(concepts.map(c => [c.id, []]));
  const attempts = [];
  for (const e of sorted) {
    if (e.type !== 'attempt') continue;
    const q = qById.get(e.question_id);
    if (!q) { issues.push(`attempt ${e.id}: unknown question ${e.question_id}`); continue; }
    const review = reviewsByAttempt.get(e.id) ?? null;
    const g = resolveGrade(e, q, review);
    const perConcept = {};
    for (const [cid, s] of Object.entries(g.perConcept)) {
      const id = index.resolve(cid);
      if (!id) { issues.push(`question ${q.id}: unknown concept ${cid}`); continue; }
      perConcept[id] = s;
      history.get(id).push({
        ts: e.ts, attempt_id: e.id, question_id: q.id, score: s,
        rating: ratingFor(s, e.confidence, fullAtFor(q, config)), status: g.status,
      });
    }
    const m = metaOf(q.id);
    m.attempts++; m.last_ts = e.ts; m.last_score = g.score; m.last_status = g.status;
    attempts.push({
      id: e.id, ts: e.ts, day: dayOf(e.ts), session_id: e.session_id, question_id: q.id,
      type: q.type, confidence: e.confidence, needs_review: e.needs_review,
      score: g.score, status: g.status, source: g.source, hits: g.hits,
      self_score: e.needs_review ? selfScore(e, q) : null,
      self_hits: Array.isArray(e.self_points) ? e.self_points : e.needs_review ? (e.self_correct ? [0] : []) : null,
      review_id: review?.id ?? null, perConcept,
    });
  }

  // Concept cards.
  const endOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const conceptState = {};
  for (const c of concepts) {
    const h = history.get(c.id);
    const card = sched.cardFromHistory(h);
    const recall = sched.recall(card, now);
    const mastery = !card ? 'new' : (stateName(card) === 'review' && card.stability >= masteredDays ? 'mastered' : 'learning');
    conceptState[c.id] = {
      topic: c.topic,
      state: stateName(card),
      due: card ? isoLocal(card.due) : null,
      stability: card ? round(card.stability, 4) : null,
      difficulty: card ? round(card.difficulty, 4) : null,
      reps: card?.reps ?? 0,
      lapses: card?.lapses ?? 0,
      last_review: card?.last_review ? isoLocal(card.last_review) : null,
      attempts: h.length,
      full: h.filter(x => x.score >= FULL).length,
      recall: recall == null ? null : round(recall, 4),
      mastery,
      archived: focus.conceptArchived(c.id),
      priority: focus.priorityOf(c.id),
      // Archived concepts keep their schedule but are never due.
      due_now: card && !focus.conceptArchived(c.id) ? card.due <= now : false,
      due_today: card && !focus.conceptArchived(c.id) ? card.due < endOfToday : false,
      history: h.map(({ ts, attempt_id, question_id, score, rating, status }) =>
        ({ ts, attempt_id, question_id, score: round(score, 4), rating, status })),
    };
  }

  // Stats.
  const days = {};
  const accuracy = {};
  const agreement = {};
  const confidence = { 1: { n: 0, score_sum: 0 }, 2: { n: 0, score_sum: 0 }, 3: { n: 0, score_sum: 0 } };
  const topicOf = id => index.byId.get(id)?.topic;
  for (const a of attempts) {
    const d = (days[a.day] ??= { attempts: 0, final: 0, score_sum: 0, pending: 0 });
    d.attempts++;
    if (a.status === 'pending') { d.pending++; continue; } // pending counts for streak, not accuracy
    d.final++; d.score_sum += a.score;
    confidence[a.confidence].n++; confidence[a.confidence].score_sum += a.score;
    const week = isoWeek(a.day);
    const topics = groupByTopic(a.perConcept, topicOf);
    for (const [t, scores] of Object.entries(topics)) {
      const w = ((accuracy[t] ??= {})[week] ??= { n: 0, score_sum: 0 });
      w.n++; w.score_sum += mean(scores);
    }
    if (a.source === 'review') {
      for (const t of Object.keys(topics)) {
        const g = (agreement[t] ??= { n: 0, agree: 0, self_sum: 0, claude_sum: 0 });
        g.n++; g.self_sum += a.self_score; g.claude_sum += a.score;
        if (Math.abs(a.self_score - a.score) < 0.001) g.agree++;
      }
    }
  }

  const topics = {};
  for (const c of concepts) {
    const s = conceptState[c.id];
    const t = (topics[c.topic] ??= { concepts: 0, new: 0, learning: 0, mastered: 0, recall_sum: 0, recall_n: 0, due_now: 0, due_today: 0,
      archived: focus.topicArchived(c.topic), priority: focus.topicPriority(c.topic), archived_concepts: 0 });
    if (s.archived) t.archived_concepts++;
    t.concepts++; t[s.mastery]++;
    if (s.recall != null) { t.recall_sum += s.recall; t.recall_n++; }
    if (s.due_now) t.due_now++;
    if (s.due_today) t.due_today++;
  }
  for (const t of Object.values(topics)) {
    t.recall_avg = t.recall_n ? round(t.recall_sum / t.recall_n, 4) : null;
    t.recall_sum = round(t.recall_sum, 4);
  }

  const reviews = [];
  for (const a of attempts) {
    if (a.source !== 'review') continue;
    const r = reviewsByAttempt.get(a.id);
    reviews.push({
      id: r.id, ts: r.ts, attempt_id: a.id, question_id: a.question_id, self_score: round(a.self_score, 4),
      score: round(r.score, 4), points_hit: r.points_hit, points_partial: r.points_partial ?? [], self_points: a.self_hits,
      comment: r.comment, missed_notes: r.missed_notes ?? [], differs: Math.abs(a.self_score - r.score) >= 0.001,
      regrade: !!r.regrade, dispute: r.dispute ?? null, rubric_issue: r.rubric_issue ?? null,
    });
  }
  reviews.sort(byTs).reverse();

  const pending = attempts.filter(a => a.status === 'pending').length;
  const streak = computeStreak(days, today, threshold);

  const state = {
    v: 1, generated: isoLocal(now),
    concepts: conceptState,
    questions: Object.fromEntries(qMeta),
  };
  const stats = {
    v: 1, generated: isoLocal(now), today,
    streak: { ...streak, threshold, today_count: days[today]?.attempts ?? 0 },
    totals: {
      attempts: attempts.length, pending,
      due_now: Object.values(conceptState).filter(s => s.due_now).length,
      due_today: Object.values(conceptState).filter(s => s.due_today).length,
      concepts: concepts.length,
      tested: Object.values(conceptState).filter(s => s.attempts > 0).length,
      flags_open: [...qMeta.values()].filter(m => m.flagged).length,
    },
    days: roundDeep(days),
    accuracy: roundDeep(accuracy),
    topics,
    calibration: { agreement: roundDeep(agreement), confidence: roundDeep(confidence) },
    recent_reviews: reviews.slice(0, 200),
  };
  return { state, stats, attempts, issues };
}

export function computeStreak(days, today, threshold) {
  const met = d => (days[d]?.attempts ?? 0) >= threshold;
  let current = 0;
  let d = met(today) ? today : addDays(today, -1); // today not done yet doesn't break the streak
  while (met(d)) { current++; d = addDays(d, -1); }
  let best = 0, run = 0, prev = null;
  for (const day of Object.keys(days).sort()) {
    if (!met(day)) { run = 0; prev = day; continue; }
    run = prev && addDays(prev, 1) === day && met(prev) ? run + 1 : 1;
    best = Math.max(best, run);
    prev = day;
  }
  return { current, best: Math.max(best, current), today_met: met(today) };
}

function groupByTopic(perConcept, topicOf) {
  const out = {};
  for (const [id, s] of Object.entries(perConcept)) {
    const t = topicOf(id);
    if (t) (out[t] ??= []).push(s);
  }
  return out;
}

const mean = xs => xs.reduce((a, b) => a + b, 0) / xs.length;
const round = (x, n) => Math.round(x * 10 ** n) / 10 ** n;
function roundDeep(o) {
  return JSON.parse(JSON.stringify(o, (k, v) => (typeof v === 'number' ? round(v, 4) : v)));
}
