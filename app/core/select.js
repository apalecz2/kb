// Builds a quiz session from scope, size and state. Pure.
import { MISS, FULL } from './grade.js';
import { makeFocus, archivedButAsked, weightedMerge } from './focus.js';
import { conceptIndex } from './schema.js';
import { inTopic, dayOf, isoLocal } from './util.js';

export const SCOPE_KINDS = ['topic', 'concept', 'source', 'recent'];

/**
 * What a session mixes: `balanced` keeps a share of every session for new concepts (within a
 * daily limit) and fills the rest with due reviews; `new` puts every new concept first; `review`
 * asks no new concepts.
 */
export const MIXES = ['balanced', 'new', 'review'];
export const TYPES = ['mc', 'cloze', 'short', 'long'];
/** What questions are for: talking about it in an interview, or learning and checking the material. */
export const STYLES = ['interview', 'learn'];

/**
 * Narrows a session further than its scope. Every field is optional; an empty list means "any".
 * { concepts: ids named outright (archived ones included), sources: ids, style, types, difficulty }
 */
export function questionFits(q, f) {
  if (!f) return true;
  if (f.sources?.length && !f.sources.some(id => questionFromSource(q, id))) return false;
  if (f.types?.length && !f.types.includes(q.type)) return false;
  if (f.difficulty && q.difficulty !== f.difficulty) return false;
  return f.style !== 'interview' || q.style !== 'learn'; // for learning, either kind is useful
}

/** Defaults for config.session. */
export const SESSION_DEFAULTS = { new_share: 0.4, new_per_day: 20, new_order: 'recent', review_ahead: true };

/** Limits that keep a session from being mostly things the learner just got wrong. */
const MAX_FOLLOWUPS = 2;
const MISSED_SHARE = 0.2;
const MISSED_DAYS = 7;
export const MAX_FIXES = 3;
const MAX_WARMUP = 4;
const LONG_SHARE = 0.2;

export const sessionSettings = config => ({ ...SESSION_DEFAULTS, ...(config?.session ?? {}) });
export const parseMix = m => (MIXES.includes(m) ? m : 'balanced');

/** Parse "all" | "topic:networking/dns" | "concept:dns.ttl" | "source:ddia" | "recent:7" (days). */
export function parseScope(s) {
  if (!s || s === 'all') return { kind: 'all' };
  const i = s.indexOf(':');
  const kind = s.slice(0, i), value = s.slice(i + 1);
  if (kind === 'recent') return /^[1-9]\d{0,3}$/.test(value) ? { kind, value } : { kind: 'all' };
  if (SCOPE_KINDS.includes(kind) && value) return { kind, value };
  return { kind: 'all' };
}

export function formatScope(scope) {
  return scope.kind === 'all' ? 'all' : `${scope.kind}:${scope.value}`;
}

/** Undirected neighbour map from `related`. */
export function neighbours(concepts) {
  const index = conceptIndex(concepts);
  const n = new Map(concepts.map(c => [c.id, new Set()]));
  for (const c of concepts) for (const r of c.related) {
    const id = index.resolve(r);
    if (id && id !== c.id) { n.get(c.id).add(id); n.get(id).add(c.id); }
  }
  return n;
}

/**
 * Is a question grounded in a source? Only its own `sources` count (set from the citations in the
 * note section it was written from). A concept can draw on several sources, so a concept's
 * sources say nothing about which one an older question came from.
 */
export function questionFromSource(q, sourceId) {
  return Array.isArray(q.sources) && q.sources.includes(sourceId);
}

/**
 * @param {object} [state]  replayed state; `recent` scopes need its `added` dates
 */
export function conceptsInScope(scope, concepts, questions = [], state = null, now = new Date()) {
  if (scope.kind === 'all') return concepts.map(c => c.id);
  if (scope.kind === 'recent') {
    // Added within the last N days, counting today as one.
    const since = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (Number(scope.value) - 1));
    return concepts.filter(c => { const a = state?.concepts?.[c.id]?.added; return a && Date.parse(a) >= since; }).map(c => c.id);
  }
  if (scope.kind === 'topic') return concepts.filter(c => inTopic(c.topic, scope.value)).map(c => c.id);
  const index = conceptIndex(concepts);
  if (scope.kind === 'source') {
    const ids = new Set(concepts.filter(c => c.sources?.includes(scope.value)).map(c => c.id));
    for (const q of questions) if (q.sources?.includes(scope.value)) for (const c of q.concepts) if (index.resolve(c)) ids.add(index.resolve(c));
    return concepts.map(c => c.id).filter(id => ids.has(id));
  }
  const id = index.resolve(scope.value);
  if (!id) return [];
  return [id, ...neighbours(concepts).get(id)];
}

/** Questions that can be asked at all: not retired, not flagged and awaiting a rewrite. */
export function activeQuestions(questions, state) {
  return questions.filter(q => {
    const m = state.questions[q.id];
    return !m || (!m.retired && !m.flagged);
  });
}

/**
 * Follow-up questions (`drill_of`) not yet answered fully right, counted per parent question.
 * While a long question has open follow-ups, the follow-ups are asked instead of it.
 */
export function openDrills(questions, state) {
  const out = new Map();
  for (const q of questions) {
    const parent = q.drill_of?.question_id;
    if (!parent) continue;
    const m = state.questions[q.id];
    if (m?.retired || m?.last_score >= FULL) continue;
    out.set(parent, (out.get(parent) ?? 0) + 1);
  }
  return out;
}

/**
 * Can this question be asked now? Not seen within `unseen_days` (`long_answer.repeat_days` for
 * long answers), unless the last attempt was a miss. A missed written answer (short or long)
 * waits `written_retry_days` first, so other questions and follow-ups on the concept come up
 * before the same prompt does. A long answer with open follow-ups waits until they are
 * answered: practise the missed points, not the whole answer again.
 * @param {Map} [drills]  openDrills(questions, state)
 */
export function isEligible(q, state, config, now = new Date(), drills = null) {
  if (q.type === 'long' && drills?.get(q.id)) return false;
  if (q.drill_of && q.created === dayOf(isoLocal(now))) return false; // written today: let it rest
  const m = state.questions[q.id];
  if (!m || !m.last_ts) return true;
  const days = q.type === 'long' ? (config.long_answer?.repeat_days ?? 30) : (config.unseen_days ?? 14);
  const since = now - Date.parse(m.last_ts);
  if (since >= days * 86400000) return true;
  if (m.last_score == null || m.last_score >= MISS) return false;
  // Last attempt was a miss: try again, but not straight away for written answers.
  const written = q.type === 'short' || q.type === 'long';
  return !written || since >= (config.written_retry_days ?? 3) * 86400000;
}

/**
 * Concepts a session draws from: the scope, minus archived content the learner didn't ask for
 * by name (see core/focus.js).
 */
export function activeConceptsInScope(scope, concepts, questions = [], focusDoc = null, state = null, now = new Date(), filters = null) {
  if (filters?.concepts) { const index = conceptIndex(concepts); return [...new Set(filters.concepts.map(id => index.resolve(id)).filter(Boolean))]; }
  const ids = conceptsInScope(scope, concepts, questions, state, now);
  if (!focusDoc) return ids;
  const focus = makeFocus(focusDoc, concepts);
  const index = conceptIndex(concepts);
  return ids.filter(id => !focus.conceptArchived(id) || archivedButAsked(focus, scope, id, x => index.resolve(x)));
}

/**
 * Per topic: active questions, how many can be asked right now, and flagged questions awaiting a
 * rewrite. Drives the "generate more" hints and automatic top-up.
 * @returns {{ [topic]: { concepts, active, ready, flagged } }}
 */
export function supplyByTopic({ concepts, questions, state, config, now = new Date(), focus: focusDoc = null }) {
  const index = conceptIndex(concepts);
  const focus = makeFocus(focusDoc, concepts);
  const drills = openDrills(questions, state);
  const out = {};
  for (const c of concepts) out[c.topic] ??= { concepts: 0, active: 0, ready: 0, flagged: 0, archived: focus.topicArchived(c.topic), priority: focus.topicPriority(c.topic) };
  for (const c of concepts) out[c.topic].concepts++;
  for (const q of questions) {
    const m = state.questions[q.id];
    if (m?.retired) continue;
    const topics = new Set(q.concepts.map(c => index.byId.get(index.resolve(c))?.topic).filter(Boolean));
    for (const t of topics) {
      if (m?.flagged) { out[t].flagged++; continue; }
      out[t].active++;
      if (isEligible(q, state, config, now, drills)) out[t].ready++;
    }
  }
  return out;
}

/** Concepts answered for the first time today (local time). */
export function newToday(state, now = new Date()) {
  const today = dayOf(isoLocal(now));
  return Object.values(state.concepts ?? {}).filter(s => s.introduced && dayOf(s.introduced) === today).length;
}

/** Is a concept being taught (open gap) or resting after a fix, so not to be quizzed now? */
export const isResting = (s, now = new Date()) => !!s?.gap || (!!s?.rest_until && Date.parse(s.rest_until) > now);

/** Was a concept missed within the last MISSED_DAYS days? */
const missedLately = (s, now) => !!s?.last_miss && now - Date.parse(s.last_miss) < MISSED_DAYS * 86400e3;

/** The missed answers behind open gaps among these concepts, newest first: one fix per answer. */
export function openFixes(conceptIds, state) {
  const out = new Map();
  for (const id of conceptIds) {
    const s = state.concepts?.[id];
    if (!s?.gap) continue;
    const f = out.get(s.gap.attempt_id) ?? out.set(s.gap.attempt_id, { ...s.gap, concepts: [], stuck: false }).get(s.gap.attempt_id);
    f.concepts.push(id);
    f.stuck ||= !!s.stuck;
  }
  return [...out.values()].sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
}

/**
 * Which kind of question suits a concept now, best first: recognise or complete it while it is weak,
 * explain it briefly once it is solid, discuss it at length once it is ready.
 */
const LADDER = {
  weak: { mc: 0, cloze: 0, short: 1, long: 2 },
  solid: { short: 0, long: 1, mc: 2, cloze: 2 },
  ready: { long: 0, short: 1, mc: 2, cloze: 2 },
};
const QUICK = ['mc', 'cloze'];

/**
 * Build a session. A concept with an open gap is never asked: it comes back in `fixes`, to be
 * taught. One that was just fixed rests first. Recently missed concepts fill at most a fifth of a
 * session, and at most two items are follow-ups. The other concepts fall into four groups:
 *
 * - **followup**: has an open follow-up question on a point missed in a long answer;
 * - **due**: FSRS says recall has dropped to the target; lowest predicted recall first;
 * - **new**: never answered; ordered by `session.new_order` (newest material first by default);
 * - **ahead**: answered before and not due yet. Reviewing these early adds little, so they only
 *   fill space nothing else can (and not at all when `session.review_ahead` is off).
 *
 * In the `balanced` mix, `session.new_share` of the session is kept for new concepts, within
 * `session.new_per_day`; follow-ups and due reviews get the rest. Either side fills the other's
 * unused space. Topic priority orders concepts within each group. One question per concept;
 * a concept gets a second question (`extra`) only when nothing else is left.
 *
 * Only concepts with a question that can be asked now are counted; the rest are in `shortage`.
 *
 * @returns {{ items: [{question_id, concept_id, reason, topic, pass, detail}], shortage: {topic: count},
 *   scopeSize: number, plan: object, fixes: Array }}  plan: the counts and limits behind the choice, for display.
 */
export function buildSession({ scope, size, mix = 'balanced', filters = null, concepts, questions, state, config, now = new Date(), random = Math.random, focus: focusDoc = null }) {
  mix = parseMix(mix);
  const opts = sessionSettings(config);
  const index = conceptIndex(concepts);
  const focus = makeFocus(focusDoc, concepts);
  const inScope = activeConceptsInScope(scope, concepts, questions, focusDoc, state, now, filters);
  const drills = openDrills(questions, state);
  let active = activeQuestions(questions, state).filter(q => questionFits(q, filters));
  if (scope.kind === 'source') active = active.filter(q => questionFromSource(q, scope.value));

  const byQuestion = new Map(active.map(q => [q.id, q]));

  // Questions per canonical concept.
  const qsFor = new Map();
  for (const q of active) for (const c of q.concepts) {
    const id = index.resolve(c);
    if (id) (qsFor.get(id) ?? qsFor.set(id, []).get(id)).push(q);
  }

  const openFollowup = q => q.drill_of && !(state.questions[q.id]?.last_score >= FULL);
  const cs = id => state.concepts?.[id];
  // A question is out if any concept it covers is being taught or resting, not only the one it is picked for.
  const canonical = q => q.concepts.map(c => index.resolve(c)).filter(Boolean);
  const askable = q => isEligible(q, state, config, now, drills) && !canonical(q).some(id => isResting(cs(id), now));
  const allowedDrills = new Set(inScope.filter(id => !isResting(cs(id), now))
    .sort((a, b) => (cs(a)?.recall ?? 0) - (cs(b)?.recall ?? 0))
    .map(id => (qsFor.get(id) ?? []).find(q => openFollowup(q) && askable(q))?.id).filter(Boolean).slice(0, MAX_FOLLOWUPS));
  const eligible = q => askable(q) && (!openFollowup(q) || allowedDrills.has(q.id));
  const lately = q => canonical(q).some(id => missedLately(cs(id), now));

  // Group the concepts that can be asked now; the rest are short of questions.
  const followup = [], due = [], fresh = [], ahead = [];
  const shortage = {};
  let dueShort = 0, resting = 0;
  for (const id of inScope) {
    if (isResting(cs(id), now)) { if (!cs(id).gap) resting++; continue; }
    const options = (qsFor.get(id) ?? []).filter(eligible);
    const s = cs(id);
    if (!options.length) {
      const t = index.byId.get(id).topic;
      shortage[t] = (shortage[t] ?? 0) + 1;
      if (s?.due_now) dueShort++;
      continue;
    }
    if (options.some(openFollowup)) followup.push(id);
    else if (!s || !s.attempts) fresh.push(id);
    else if (s.due_now) due.push(id);
    else ahead.push(id);
  }

  const recall = id => cs(id)?.recall ?? 0;
  const ts = x => (x ? Date.parse(x) : 0);
  const order = new Map(concepts.map((c, i) => [c.id, i])); // registry order follows the notes
  const jitter = new Map(inScope.map(id => [id, random()]));
  followup.sort((a, b) => recall(a) - recall(b));
  due.sort((a, b) => (recall(a) - recall(b)) || (ts(cs(a).due) - ts(cs(b).due)));
  ahead.sort((a, b) => (recall(a) - recall(b)) || ((cs(a).stability ?? 0) - (cs(b).stability ?? 0)));
  orderNew(fresh, opts.new_order, { added: id => cs(id)?.added, topic: id => index.byId.get(id).topic, order, jitter });

  // Higher-priority topics get a bigger share of each group (3 : 2 : 1 for high : normal : low).
  const tag = (ids, reason) => weightedMerge(ids, id => focus.weightOf(id)).map(id => [id, reason]);
  const F = tag(followup, 'followup'), D = tag(due, 'due'), N = tag(fresh, 'new');
  // Concepts the learner asked for are the point of the quiz: no daily limit, due or not.
  const named = !!filters?.concepts;
  const A = opts.review_ahead || named ? tag(ahead, 'ahead') : [];

  const introduced = newToday(state, now);
  const perDay = opts.new_per_day > 0 && !named ? opts.new_per_day : Infinity;
  const newLeft = Math.max(0, perDay - introduced);
  let ranked, newTarget = null;
  if (mix === 'review') ranked = [...F, ...D, ...A];
  else if (mix === 'new') ranked = [...N, ...F, ...D, ...A];
  else {
    const allowed = N.slice(0, newLeft);
    newTarget = Math.min(allowed.length, Math.ceil(size * opts.new_share));
    const reviews = [...F, ...D], rest = size - newTarget;
    ranked = [...reviews.slice(0, rest), ...allowed.slice(0, newTarget), ...reviews.slice(rest), ...allowed.slice(newTarget), ...A];
  }

  const qJitter = new Map();
  const qj = q => qJitter.get(q.id) ?? qJitter.set(q.id, random()).get(q.id);
  const picked = [], usedQ = new Set();
  // Long answers take minutes each, so they stay few unless asked for.
  let longLeft = filters?.types?.includes('long') ? Infinity : Math.max(1, Math.floor(size * LONG_SHARE));
  // Asked for one concept by name: then practising it is the point.
  let missedLeft = scope.kind === 'concept' ? Infinity : Math.max(1, Math.floor(size * MISSED_SHARE));
  // One question per concept per pass, in rank order. Later passes give concepts a second
  // (third, ...) question only while the session is still short and unused questions remain.
  for (let pass = 0; picked.length < size; pass++) {
    const before = picked.length;
    for (const [id, reason] of ranked) {
      if (picked.length >= size) break;
      const s = cs(id);
      const options = (qsFor.get(id) ?? []).filter(q => !usedQ.has(q.id) && eligible(q) && (missedLeft > 0 || !lately(q)) && (q.type !== 'long' || longLeft > 0));
      if (options.length === 0) continue;
      // Follow-ups on missed points first, then never-seen, then the one seen longest ago; ties random.
      const gap = q => (openFollowup(q) ? 0 : 1);
      const rung = LADDER[s?.stuck ? 'weak' : s?.label] ?? LADDER.weak;
      const ease = q => rung[q.type];
      const offStyle = q => (filters?.style === 'learn' && q.style !== 'learn' ? 1 : 0);
      options.sort((a, b) => (gap(a) - gap(b)) || (offStyle(a) - offStyle(b)) || (ease(a) - ease(b)) || (lastSeen(state, a) - lastSeen(state, b)) || (qj(a) - qj(b)));
      const q = options[0];
      if (q.type === 'long') longLeft--;
      usedQ.add(q.id);
      if (lately(q)) missedLeft--;
      picked.push({
        question_id: q.id, concept_id: id, reason: pass ? 'extra' : reason, topic: index.byId.get(id).topic, pass,
        detail: { recall: s?.recall ?? null, due: s?.due ?? null, attempts: s?.attempts ?? 0, added: s?.added ?? null,
          added_from: s?.added_from ?? [], question_last_seen: state.questions[q.id]?.last_ts ?? null },
      });
    }
    if (picked.length === before) break;
  }

  // Keep first-pass priority ahead of repeats; interleave topics in global scope.
  const first = picked.filter(p => p.pass === 0), rest = picked.filter(p => p.pass > 0);
  const ordered = scope.kind === 'all' ? [...interleave(first), ...interleave(rest)] : picked;
  // Warm-up: open with a few quick questions on new or rusty concepts. A miss there is where a
  // lesson helps most, and it comes before the questions that build on it.
  const warm = new Set(ordered.filter(p => !cs(p.concept_id)?.attempts || cs(p.concept_id).label === 'rusty')
    .filter(p => QUICK.includes(byQuestion.get(p.question_id).type)).slice(0, MAX_WARMUP));
  const items = [...[...warm].map(p => ({ ...p, warmup: true })), ...ordered.filter(p => !warm.has(p))];

  const counts = { followup: 0, due: 0, new: 0, ahead: 0, extra: 0 };
  for (const it of items) counts[it.reason]++;
  const plan = {
    mix, size, counts,
    available: { followup: F.length, due: D.length, new: N.length, ahead: ahead.length },
    due_short: dueShort,
    resting,
    new_target: newTarget,
    new_per_day: Number.isFinite(perDay) ? perDay : 0,
    new_today: introduced,
    new_left: Number.isFinite(newLeft) ? newLeft : null,
    new_share: opts.new_share,
    new_order: opts.new_order,
    review_ahead: !!opts.review_ahead || named,
  };
  return { items, shortage, scopeSize: inScope.length, plan, fixes: openFixes(inScope, state) };
}

/**
 * Order new concepts in place. `recent`: material added on the newest day first; `oldest`: the
 * oldest day first. Within a day, topics take turns, and each topic keeps its registry order,
 * which follows the notes, so a subject is learnt in the order it is written up.
 */
export function orderNew(ids, how, { added, topic, order, jitter }) {
  if (how === 'random') { ids.sort((a, b) => jitter.get(a) - jitter.get(b)); return ids; }
  const day = id => (added(id) ? dayOf(added(id)) : '');
  const sign = how === 'oldest' ? 1 : -1;
  ids.sort((a, b) => (day(a) === day(b) ? order.get(a) - order.get(b) : (day(a) < day(b) ? -sign : sign)));
  const out = [];
  for (let i = 0; i < ids.length;) {
    let j = i;
    while (j < ids.length && day(ids[j]) === day(ids[i])) j++;
    out.push(...interleave(ids.slice(i, j).map(id => ({ id, topic: topic(id) }))).map(x => x.id));
    i = j;
  }
  ids.splice(0, ids.length, ...out);
  return ids;
}

function lastSeen(state, q) {
  const t = state.questions[q.id]?.last_ts;
  return t ? Date.parse(t) : -Infinity;
}

/** Round-robin across topics, keeping priority order within each topic. */
export function interleave(items) {
  const groups = new Map();
  for (const it of items) (groups.get(it.topic) ?? groups.set(it.topic, []).get(it.topic)).push(it);
  const queues = [...groups.values()];
  const out = [];
  while (out.length < items.length) for (const g of queues) if (g.length) out.push(g.shift());
  return out;
}
