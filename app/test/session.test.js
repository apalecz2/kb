// Session composition: new material vs reviews, daily limits, mixes, recency, and priority shares.
process.env.TZ = process.env.TZ || 'America/New_York';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSession, parseScope, newToday } from '../core/select.js';
import { weightedMerge } from '../core/focus.js';
import { conceptAdded } from '../core/recency.js';
import { seededRandom, isoLocal } from '../core/util.js';

const now = new Date('2026-11-19T12:00:00-05:00');
const daysAgo = n => isoLocal(new Date(now - n * 86400e3));
const config = { unseen_days: 14 };

/**
 * A small knowledge base: `old` concepts answered before (some due), `fresh` ones never answered.
 * @param {object} spec  { due, ahead, fresh: [[topic, addedDaysAgo], ...] }
 */
function kb({ due = 0, ahead = 0, fresh = [], introducedToday = 0 }) {
  const concepts = [], questions = [], state = { concepts: {}, questions: {} };
  const add = (id, topic, s) => {
    concepts.push({ id, title: id, topic, related: [], note: `notes/${topic}.md#x`, sources: [] });
    questions.push({ id: `q-${id}`, type: 'mc', concepts: [id] });
    state.concepts[id] = s;
  };
  for (let i = 0; i < due; i++) add(`old.due${i}`, 'x/old', { attempts: 2, due_now: true, due: daysAgo(1), recall: 0.8 + i / 1000, introduced: daysAgo(20) });
  for (let i = 0; i < ahead; i++) add(`old.ahead${i}`, 'x/old', { attempts: 2, due_now: false, due: daysAgo(-5), recall: 0.92, stability: 10, introduced: daysAgo(20) });
  for (let i = 0; i < introducedToday; i++) add(`old.today${i}`, 'x/old', { attempts: 1, due_now: false, due: daysAgo(-1), recall: 0.99, introduced: daysAgo(0) });
  fresh.forEach(([topic, ago], i) => add(`${topic.split('/')[1]}.n${i}`, topic, { attempts: 0, added: ago == null ? null : daysAgo(ago) }));
  return { concepts, questions, state };
}
const session = (k, o = {}) => buildSession({ scope: parseScope(o.scope ?? 'all'), size: o.size ?? 10, mix: o.mix, concepts: k.concepts, questions: k.questions,
  state: k.state, config: { ...config, session: o.session ?? {} }, now, random: seededRandom(3) });
const reasons = s => s.items.reduce((m, i) => ({ ...m, [i.reason]: (m[i.reason] ?? 0) + 1 }), {});

test('concepts that are not due never push new ones out', () => {
  // The old ranking asked every previously-seen concept before any new one.
  const s = session(kb({ ahead: 30, fresh: Array.from({ length: 10 }, () => ['x/new', 1]) }));
  assert.deepEqual(reasons(s), { new: 10 });
});

test('balanced keeps a share for new concepts even with a due backlog', () => {
  const s = session(kb({ due: 30, fresh: Array.from({ length: 10 }, () => ['x/new', 1]) }), { session: { new_share: 0.4 } });
  assert.deepEqual(reasons(s), { due: 6, new: 4 });
  assert.equal(s.plan.available.due, 30);
});

test('each side fills space the other leaves', () => {
  assert.deepEqual(reasons(session(kb({ due: 2, fresh: Array.from({ length: 20 }, () => ['x/new', 1]) }))), { due: 2, new: 8 });
  assert.deepEqual(reasons(session(kb({ due: 20, fresh: [['x/new', 1]] }))), { due: 9, new: 1 });
});

test('the daily limit caps new concepts in balanced sessions, not in "new first"', () => {
  const k = kb({ due: 2, introducedToday: 18, fresh: Array.from({ length: 10 }, () => ['x/new', 1]) });
  assert.equal(newToday(k.state, now), 18);
  const s = session(k, { session: { new_per_day: 20, review_ahead: false } });
  assert.deepEqual(reasons(s), { due: 2, new: 2 });
  assert.equal(s.plan.new_left, 2);
  assert.equal(reasons(session(k, { mix: 'new', session: { new_per_day: 20 } })).new, 10);
  assert.equal(reasons(session(k, { session: { new_per_day: 0 } })).new, 8, '0 means no limit');
});

test('mixes: reviews only asks no new concepts; review ahead fills only when on', () => {
  const k = kb({ due: 3, ahead: 4, fresh: Array.from({ length: 5 }, () => ['x/new', 1]) });
  assert.deepEqual(reasons(session(k, { mix: 'review' })), { due: 3, ahead: 4 });
  assert.deepEqual(reasons(session(k, { mix: 'review', session: { review_ahead: false } })), { due: 3 });
  assert.deepEqual(reasons(session(k, { mix: 'new', size: 5 })), { new: 5 }, 'new first');
});

test('new concepts: newest day first, topics take turns within a day, notes order within a topic', () => {
  const k = kb({ fresh: [['x/old', 9], ['x/old', 9], ['x/a', 1], ['x/a', 1], ['x/b', 1], ['x/b', 1]] });
  const ids = session(k, { size: 6, scope: 'topic:x', mix: 'new' }).items.map(i => i.concept_id);
  assert.deepEqual(ids, ['a.n2', 'b.n4', 'a.n3', 'b.n5', 'old.n0', 'old.n1']);
  const oldest = session(k, { size: 6, scope: 'topic:x', mix: 'new', session: { new_order: 'oldest' } }).items.map(i => i.concept_id);
  assert.deepEqual(oldest.slice(0, 2), ['old.n0', 'old.n1']);
});

test('recent scope: only concepts added in the last N days', () => {
  const k = kb({ due: 2, fresh: [['x/a', 0], ['x/a', 6], ['x/a', 7], ['x/a', null]] });
  const ids = session(k, { scope: 'recent:7', mix: 'new' }).items.map(i => i.concept_id).sort();
  assert.deepEqual(ids, ['a.n0', 'a.n1'], 'today and 6 days ago; not 7 days ago or undated');
  assert.deepEqual(parseScope('recent:abc'), { kind: 'all' });
});

test('every item says why it was chosen', () => {
  const s = session(kb({ due: 1, fresh: [['x/a', 2]] }));
  const n = s.items.find(i => i.reason === 'new');
  assert.equal(n.detail.added, daysAgo(2));
  assert.equal(s.items.find(i => i.reason === 'due').detail.recall, 0.8);
});

test('priority shares are per concept, not per priority class', () => {
  // One low topic (3 concepts) against many normal concepts: the low one gets about half a normal
  // concept's share, not a whole class's third.
  const items = [...Array.from({ length: 12 }, (_, i) => `n${i}`), 'l0', 'l1', 'l2'];
  const front = weightedMerge(items, x => (x[0] === 'l' ? 1 : 2)).slice(0, 9);
  assert.ok(front.filter(x => x[0] === 'l').length <= 1, front.join(','));
});

test('concepts are dated by the ingest that added them, else their first question', () => {
  const concepts = [{ id: 'a.one' }, { id: 'a.two' }, { id: 'a.three', aliases: ['a.old'] }].map(c => ({ related: [], ...c }));
  const sources = [
    { id: 's1', ingests: [{ ts: '2026-11-10T10:00:00-05:00', concepts: ['a.one'] }] },
    { id: 's2', ingests: [{ ts: '2026-11-12T10:00:00-05:00', concepts: ['a.one', 'a.old'], with: ['s3'] }] },
  ];
  const questions = [{ id: 'q-1', concepts: ['a.two'], created: '2026-11-05' }, { id: 'q-2', concepts: ['a.one'], created: '2026-11-01' }];
  const m = conceptAdded(concepts, sources, questions);
  assert.deepEqual(m.get('a.one'), { ts: '2026-11-10T10:00:00-05:00', sources: ['s1'] }, 'earliest ingest wins; questions ignored');
  assert.deepEqual(m.get('a.three').sources, ['s2', 's3'], 'aliases resolve; ingested-with sources count');
  assert.equal(m.get('a.two').ts, '2026-11-05T00:00:00');
});

test('a quiz can be narrowed by concept, source, style and type', () => {
  const k = kb({ due: 4, ahead: 2, introducedToday: 1, fresh: [['x/new', 1], ['x/new', 1]] });
  k.questions.forEach((q, i) => { q.sources = [i % 2 ? 'b' : 'a']; });
  k.questions.push({ id: 'q-learn', type: 'short', style: 'learn', concepts: ['old.due0'], sources: ['a'] });
  const ids = filters => buildSession({ scope: { kind: 'all' }, size: 10, filters, concepts: k.concepts, questions: k.questions, state: k.state, config: { ...config, session: { new_per_day: 1, review_ahead: false } }, now, random: seededRandom(3) }).items;
  assert.ok(ids({ sources: ['a'] }).every(i => k.questions.find(q => q.id === i.question_id).sources.includes('a')));
  assert.deepEqual(ids({ concepts: ['old.due1', 'old.ahead0', 'new.n0', 'gone'] }).map(i => i.concept_id).sort(), ['new.n0', 'old.ahead0', 'old.due1'],
    'named concepts are asked even when not due or past the daily limit');
  assert.ok(!ids({ style: 'interview' }).some(i => i.question_id === 'q-learn'));
  assert.equal(ids({ style: 'learn', concepts: ['old.due0'] })[0].question_id, 'q-learn', 'learning questions come first when asked for');
  assert.deepEqual(ids({ types: ['short'] }).map(i => i.question_id), ['q-learn']);
});
