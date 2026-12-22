// Replays the whole log into state.json and stats.json. Pure: everything is passed in.
import { resolveGrade, ratingFor, selfScore, fullAtFor, FULL, MISS } from './grade.js';
import { makeScheduler, stateName } from './scheduler.js';
import { conceptIndex } from './schema.js';
import { makeFocus } from './focus.js';
import { conceptAdded } from './recency.js';
import { dayOf, isoLocal, isoWeek, addDays, dayCount, daysBetween } from './util.js';

/** After a miss is fixed, the concept rests this long before a quiz asks about it again. */
export const REST_DAYS = 2;

/** Predicted recall below which a concept counts as rusty. */
const RUSTY = 0.7;
/** "Interview-ready" takes a written answer at least this good, this recently. */
const READY_SCORE = 0.75, READY_DAYS = 30;

const byTs = (a, b) => (Date.parse(a.ts) - Date.parse(b.ts)) || (a._line ?? 0) - (b._line ?? 0);

/**
 * @param {object} p
 * @param {object} p.config      parsed config.json
 * @param {Array}  p.concepts    concepts.json .concepts
 * @param {Array}  p.questions   valid questions from pool.jsonl
 * @param {Array}  p.events      valid events from attempts.jsonl, in file order
 * @param {Date}   p.now
 * @param {object} [p.focus]   focus.json: archived content is left out of due counts
 * @param {Array}  [p.sources] sources.json .sources: ingest records date each concept (`added`)
 * @returns {{ state, stats, attempts, issues }}
 */
export function replay({ config, concepts, questions, events, now = new Date(), focus: focusDoc = null, sources = [] }) {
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
  const lastLesson = new Map(); // concept id -> its latest lesson event
  const fixedAttempts = new Set(), fixes = {}; // day -> misses fixed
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
    } else if (e.type === 'lesson') {
      if (!attemptIds.has(e.attempt_id)) { issues.push(`lesson ${e.id}: unknown attempt ${e.attempt_id}`); continue; }
      const id = index.resolve(e.concept_id);
      if (!id) { issues.push(`lesson ${e.id}: unknown concept ${e.concept_id}`); continue; }
      lastLesson.set(id, e);
      // A fix counts toward the streak once per missed answer, and only if the learner said it back.
      if (e.outcome === 'fixed' && e.response?.trim() && !fixedAttempts.has(e.attempt_id)) {
        fixedAttempts.add(e.attempt_id);
        fixes[dayOf(e.ts)] = (fixes[dayOf(e.ts)] ?? 0) + 1;
      }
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
  const added = conceptAdded(concepts, sources, questions);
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
      // How you've actually done lately: mean score of the last 3 answers. Unlike recall, this
      // doesn't drift with time since the last review.
      recent_score: h.length ? round(mean(h.slice(-3).map(x => x.score)), 4) : null,
      added: added.get(c.id)?.ts ?? null,
      added_from: added.get(c.id)?.sources ?? [],
      introduced: h[0]?.ts ?? null,
      recall: recall == null ? null : round(recall, 4),
      mastery,
      ...gapOf(h, lastLesson.get(c.id)),
      label: labelOf(h, recall, lastLesson.get(c.id), qById, now),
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

  for (const [day, n] of Object.entries(fixes)) (days[day] ??= { attempts: 0, final: 0, score_sum: 0, pending: 0 }).fixes = n;

  const topics = {};
  for (const c of concepts) {
    const s = conceptState[c.id];
    const t = (topics[c.topic] ??= { concepts: 0, new: 0, learning: 0, mastered: 0, recall_sum: 0, recall_n: 0, due_now: 0, due_today: 0,
      archived: focus.topicArchived(c.topic), priority: focus.topicPriority(c.topic), archived_concepts: 0 });
    if (s.archived) t.archived_concepts++;
    t.concepts++; t[s.mastery]++;
    (t.labels ??= {})[s.label] = (t.labels[s.label] ?? 0) + 1;
    if (s.attempts > 0) t.started = (t.started ?? 0) + 1;
    if (s.recall != null) { t.recall_sum += s.recall; t.recall_n++; }
    if (s.due_now) t.due_now++;
    if (s.due_today) t.due_today++;
  }
  for (const t of Object.values(topics)) {
    t.started ??= 0;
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
  const streak = computeStreak(days, today, threshold, config.streak ?? {});

  const state = {
    v: 1, generated: isoLocal(now),
    concepts: conceptState,
    questions: Object.fromEntries(qMeta),
  };
  const stats = {
    v: 1, generated: isoLocal(now), today,
    streak: { ...streak, threshold, today_count: dayCount(days[today]),
      days_away: attempts.length ? daysBetween(attempts.at(-1).day, today) : null },
    totals: {
      attempts: attempts.length, pending,
      due_now: Object.values(conceptState).filter(s => s.due_now).length,
      due_today: Object.values(conceptState).filter(s => s.due_today).length,
      concepts: concepts.length,
      tested: Object.values(conceptState).filter(s => s.attempts > 0).length,
      not_started: Object.values(conceptState).filter(s => s.attempts === 0 && !s.archived).length,
      new_today: Object.values(conceptState).filter(s => s.introduced && dayOf(s.introduced) === today).length,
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

/**
 * Streak days, with repair and freezes. Everything is derived from per-day answer counts, so the
 * result is the same however often the log is replayed.
 *
 * - A day is **met** when it has at least `threshold` answers; a fixed miss counts as an answer.
 * - **Repair:** a missed day is made up by answering more than the threshold on the next
 *   `repair_window_days` days. The surplus on those days fills the missed day's shortfall
 *   (earliest missed day first). While its window is still open the day is **pending**: the
 *   streak isn't broken yet.
 * - **Freezes:** every `freeze_every` met (or repaired) days in a row earns a freeze, up to
 *   `max_freezes` banked. A missed day whose repair window has closed uses one automatically
 *   (**frozen**): the streak continues but the day doesn't add to it.
 * - Today not being met yet never breaks the streak.
 *
 * @param {object} days       { 'YYYY-MM-DD': { attempts, fixes? } }
 * @param {string} today
 * @param {number} threshold
 * @param {object} [opts]     { repair_window_days = 2, freeze_every = 7, max_freezes = 2 }
 * @returns {{ current, best, today_met, freezes, repair, status }}
 *   repair: the earliest missed day that can still be repaired:
 *     { day, deadline, more_today, pending_days } (more_today: answers needed today to repair it)
 *   status: { day: 'met'|'repaired'|'frozen'|'missed'|'pending'|'open' } from the first active day
 */
export function computeStreak(days, today, threshold, opts = {}) {
  const window = opts.repair_window_days ?? 2;
  const freezeEvery = opts.freeze_every ?? 7;
  const maxFreezes = opts.max_freezes ?? 2;
  const count = d => dayCount(days[d]);
  const active = Object.keys(days).filter(d => count(d) > 0 && d <= today).sort();
  const status = {};
  if (!active.length) return { current: 0, best: 0, today_met: false, freezes: 0, repair: null, status };

  const used = {}; // surplus already spent repairing earlier days
  const surplus = d => Math.max(0, count(d) - threshold - (used[d] ?? 0));
  let freezes = 0, toFreeze = 0, current = 0, best = 0, repair = null, pendingDays = 0;

  for (let d = active[0]; d <= today; d = addDays(d, 1)) {
    if (count(d) >= threshold) status[d] = 'met';
    else if (d === today) status[d] = 'open';
    else {
      const deficit = threshold - count(d);
      const after = [];
      for (let k = 1; k <= window; k++) { const x = addDays(d, k); if (x <= today) after.push(x); }
      const avail = after.reduce((a, x) => a + surplus(x), 0);
      if (window > 0 && avail >= deficit) {
        let need = deficit;
        for (const x of after) { const take = Math.min(need, surplus(x)); used[x] = (used[x] ?? 0) + take; need -= take; }
        status[d] = 'repaired';
      } else if (window > 0 && addDays(d, window) >= today) {
        status[d] = 'pending'; // can still be repaired
        pendingDays++;
        if (!repair) {
          const todaySurplus = surplus(today);
          repair = {
            day: d, deadline: addDays(d, window),
            // Reach the threshold today, then the rest of the shortfall on top.
            more_today: Math.max(0, threshold - count(today)) + (deficit - (avail - todaySurplus)) - todaySurplus,
          };
        }
      } else if (freezes > 0) { freezes--; status[d] = 'frozen'; }
      else status[d] = 'missed';
    }

    const st = status[d];
    if (st === 'met' || st === 'repaired') {
      current++;
      if (freezeEvery > 0 && ++toFreeze >= freezeEvery) { toFreeze = 0; freezes = Math.min(maxFreezes, freezes + 1); }
    } else if (st === 'missed') { current = 0; toFreeze = 0; }
    // frozen, pending and open keep the streak without adding to it
    best = Math.max(best, current);
  }
  if (repair) repair.pending_days = pendingDays;
  return { current, best, today_met: count(today) >= threshold, freezes, repair, status };
}

/**
 * Where a concept stands after its latest answer.
 * - gap: that answer was a miss and no fix has been recorded since: teach it, don't quiz it.
 * - rest_until: the miss was fixed; leave the concept alone until then.
 * - last_miss: when it was last missed. stuck: 3 or more misses in the last 5 answers.
 */
function gapOf(h, lesson) {
  const last = h.at(-1);
  const out = { gap: null, rest_until: null, last_miss: h.findLast(x => x.score < MISS)?.ts ?? null, stuck: h.slice(-5).filter(x => x.score < MISS).length >= 3 };
  if (!last || last.score >= MISS) return out;
  const fixed = lesson?.outcome === 'fixed' && Date.parse(lesson.ts) >= Date.parse(last.ts);
  if (fixed) out.rest_until = isoLocal(new Date(Date.parse(lesson.ts) + REST_DAYS * 86400e3));
  else out.gap = { attempt_id: last.attempt_id, question_id: last.question_id, ts: last.ts };
  return out;
}

/**
 * How ready the learner is to talk about a concept:
 * new (never asked), gap (missed, not fixed), rusty (missed last time or probably fading),
 * ready (a good written answer in the last month: could discuss it in an interview), else solid.
 */
function labelOf(h, recall, lesson, qById, now) {
  if (!h.length) return 'new';
  if (gapOf(h, lesson).gap) return 'gap';
  if (h.at(-1).score < MISS || recall < RUSTY) return 'rusty';
  const written = x => ['short', 'long'].includes(qById.get(x.question_id).type) && x.score >= READY_SCORE && now - Date.parse(x.ts) < READY_DAYS * 86400e3;
  return h.some(written) ? 'ready' : 'solid';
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
