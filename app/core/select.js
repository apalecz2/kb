// Builds a quiz session from scope, size and state. Pure.
import { MISS, FULL } from './grade.js';
import { makeFocus, archivedButAsked, weightedMerge } from './focus.js';
import { conceptIndex } from './schema.js';
import { inTopic } from './util.js';

export const SCOPE_KINDS = ['topic', 'concept', 'source'];

/** Parse "all" | "topic:networking/dns" | "concept:dns.ttl" | "source:ddia". */
export function parseScope(s) {
  if (!s || s === 'all') return { kind: 'all' };
  const i = s.indexOf(':');
  const kind = s.slice(0, i), value = s.slice(i + 1);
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

export function conceptsInScope(scope, concepts, questions = []) {
  if (scope.kind === 'all') return concepts.map(c => c.id);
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
export function activeConceptsInScope(scope, concepts, questions = [], focusDoc = null) {
  const ids = conceptsInScope(scope, concepts, questions);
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

/**
 * @returns {{ items: [{question_id, concept_id, reason}], shortage: {topic: count}, scopeSize: number }}
 */
export function buildSession({ scope, size, concepts, questions, state, config, now = new Date(), random = Math.random, focus: focusDoc = null }) {
  const index = conceptIndex(concepts);
  const focus = makeFocus(focusDoc, concepts);
  const inScope = activeConceptsInScope(scope, concepts, questions, focusDoc);
  const drills = openDrills(questions, state);
  let active = activeQuestions(questions, state);
  if (scope.kind === 'source') active = active.filter(q => questionFromSource(q, scope.value));

  // Questions per canonical concept.
  const qsFor = new Map();
  for (const q of active) for (const c of q.concepts) {
    const id = index.resolve(c);
    if (id) (qsFor.get(id) ?? qsFor.set(id, []).get(id)).push(q);
  }

  const eligible = q => isEligible(q, state, config, now, drills);

  // Rank concepts: due (most overdue first), then lowest recall, then new.
  const jitter = new Map(inScope.map(id => [id, random()]));
  const due = [], seen = [], fresh = [];
  for (const id of inScope) {
    const s = state.concepts[id];
    if (!s || s.attempts === 0) fresh.push(id);
    else if (s.due_now) due.push(id);
    else seen.push(id);
  }
  due.sort((a, b) => Date.parse(state.concepts[a].due) - Date.parse(state.concepts[b].due));
  seen.sort((a, b) => (state.concepts[a].recall ?? 0) - (state.concepts[b].recall ?? 0));
  fresh.sort((a, b) => jitter.get(a) - jitter.get(b));
  // Higher-priority topics get a bigger share of the session (3 : 2 : 1 for high : normal : low).
  const ranked = weightedMerge([...due.map(id => [id, 'due']), ...seen.map(id => [id, 'weak']), ...fresh.map(id => [id, 'new'])], ([id]) => focus.weightOf(id));

  // Concepts in scope with no question I can be asked right now, by topic.
  const shortage = {};
  for (const id of inScope) {
    if (!(qsFor.get(id) ?? []).some(eligible)) {
      const t = index.byId.get(id).topic;
      shortage[t] = (shortage[t] ?? 0) + 1;
    }
  }

  const qJitter = new Map();
  const qj = q => qJitter.get(q.id) ?? qJitter.set(q.id, random()).get(q.id);
  const picked = [], usedQ = new Set();
  // One question per concept per pass, in priority order. Later passes give concepts a second
  // (third, ...) question only while the session is still short and unused questions remain.
  for (let pass = 0; picked.length < size; pass++) {
    const before = picked.length;
    for (const [id, reason] of ranked) {
      if (picked.length >= size) break;
      const options = (qsFor.get(id) ?? []).filter(q => !usedQ.has(q.id) && eligible(q));
      if (options.length === 0) continue;
      // Follow-ups on missed points first, then never-seen, then the one seen longest ago; ties random.
      const gap = q => (q.drill_of && !(state.questions[q.id]?.last_score >= FULL) ? 0 : 1);
      options.sort((a, b) => (gap(a) - gap(b)) || (lastSeen(state, a) - lastSeen(state, b)) || (qj(a) - qj(b)));
      usedQ.add(options[0].id);
      picked.push({ question_id: options[0].id, concept_id: id, reason, topic: index.byId.get(id).topic, pass });
    }
    if (picked.length === before) break;
  }

  // Keep first-pass priority ahead of repeats; interleave topics in global scope.
  const first = picked.filter(p => p.pass === 0), rest = picked.filter(p => p.pass > 0);
  const items = scope.kind === 'all' ? [...interleave(first), ...interleave(rest)] : picked;
  return { items, shortage, scopeSize: inScope.length };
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
