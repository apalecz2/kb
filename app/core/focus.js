// Study focus: per-topic priority and archiving, and archived concepts (focus.json). Pure.
//
// focus.json: { "v": 1,
//   "topics":   { "networking/dns": { "priority": "high" }, "scrum": { "archived": "2026-11-11" } },
//   "concepts": { "dns.ttl": { "archived": "2026-11-11" } } }
//
// A topic's settings apply to its subtopics unless they set their own priority. Archived content
// keeps its history but is left out of "All topics" sessions, due counts and automatic top-ups.
import { topicAncestors } from './util.js';
import { conceptIndex } from './schema.js';

export const PRIORITIES = ['high', 'normal', 'low'];
/** Share of an "All topics" session per concept, relative to normal. */
export const PRIORITY_WEIGHT = { high: 3, normal: 2, low: 1 };
export const EMPTY_FOCUS = { v: 1, topics: {}, concepts: {} };

export function makeFocus(doc, concepts = []) {
  const topics = doc?.topics ?? {}, cs = doc?.concepts ?? {};
  const index = conceptIndex(concepts);
  const topicOf = id => index.byId.get(index.resolve(id) ?? id)?.topic ?? null;
  const topicArchived = t => !!t && topicAncestors(t).some(a => topics[a]?.archived);
  const topicPriority = t => {
    if (!t) return 'normal';
    for (const a of topicAncestors(t).reverse()) if (topics[a]?.priority) return topics[a].priority;
    return 'normal';
  };
  const ownArchived = id => !!cs[index.resolve(id) ?? id]?.archived;
  return {
    topicArchived, topicPriority, ownArchived,
    conceptArchived: id => ownArchived(id) || topicArchived(topicOf(id)),
    priorityOf: id => topicPriority(topicOf(id)),
    weightOf: id => PRIORITY_WEIGHT[topicPriority(topicOf(id))] ?? PRIORITY_WEIGHT.normal,
  };
}

/**
 * Is an archived concept still asked in this scope? Only when the learner asked for it directly:
 * the concept itself, or a topic scope inside an archived topic (an archived concept stays out).
 */
export function archivedButAsked(focus, scope, id, resolve = x => x) {
  if (scope.kind === 'concept') return resolve(scope.value) === id;
  if (scope.kind === 'topic') return focus.topicArchived(scope.value) && !focus.ownArchived(id);
  return false;
}

/**
 * Merge items from several priority classes so each item's share of the front of the list is
 * proportional to its weight: smooth weighted round robin, keeping each class's own order.
 * A class's weight is its item weight times the items it has left, so a single low-priority
 * topic doesn't get a whole class's share against many normal ones.
 * @param {Array} items  in priority-blind order
 * @param {(item) => number} weightOf
 */
export function weightedMerge(items, weightOf) {
  const classes = new Map();
  for (const it of items) {
    const w = weightOf(it);
    (classes.get(w) ?? classes.set(w, []).get(w)).push(it);
  }
  if (classes.size < 2) return items;
  const queues = [...classes].map(([w, list]) => ({ w, list, cur: 0 }));
  const out = [];
  while (out.length < items.length) {
    const live = queues.filter(q => q.list.length);
    const share = q => q.w * q.list.length;
    for (const q of live) q.cur += share(q);
    const best = live.reduce((a, b) => (b.cur > a.cur ? b : a));
    best.cur -= live.reduce((a, q) => a + share(q), 0);
    out.push(best.list.shift());
  }
  return out;
}
