// Selection rules for long answers with follow-ups, archived content, and topic priority.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSession, isEligible, openDrills, activeConceptsInScope, parseScope } from '../core/select.js';
import { weightedMerge, makeFocus } from '../core/focus.js';
import { ratingFor, fullAtFor, resolveGrade } from '../core/grade.js';
import { seededRandom } from '../core/util.js';

const config = { unseen_days: 14, long_answer: { full_at: 0.75, repeat_days: 30 } };
const now = new Date('2026-11-11T12:00:00-05:00');
const daysAgo = d => new Date(now - d * 86400e3).toISOString();
const concepts = [
  { id: 'a.one', title: 'One', topic: 'x/a', related: [], note: 'notes/x/a.md' },
  { id: 'a.two', title: 'Two', topic: 'x/a', related: [], note: 'notes/x/a.md' },
  { id: 'b.one', title: 'B one', topic: 'x/b', related: [], note: 'notes/x/b.md' },
];
const q = (id, type, concept, extra = {}) => ({ id, type, concepts: [concept], ...extra });

test('a long answer that is mostly right counts as a success', () => {
  const long = { type: 'long' }, short = { type: 'short' };
  assert.equal(ratingFor(0.8, 2, fullAtFor(long, config)), 3, '4 of 5 points, fairly sure: Good');
  assert.equal(ratingFor(0.8, 2, fullAtFor(short, config)), 2, 'short answers still need every point for Good');
  assert.equal(ratingFor(0.6, 2, fullAtFor(long, config)), 2, 'below the threshold: Hard');
});

test('partial points count half, per concept', () => {
  const q = { type: 'short', concepts: ['a.one', 'a.two'], key_points: [{ point: 'x', concept: 'a.one' }, { point: 'y', concept: 'a.one' }, { point: 'z', concept: 'a.two' }] };
  const g = resolveGrade({ needs_review: true }, q, { points_hit: [0], points_partial: [1, 2], score: 0.6667 });
  assert.deepEqual(g.perConcept, { 'a.one': 0.75, 'a.two': 0.5 });
});

test('a missed written answer waits a few days; a missed mc can come straight back', () => {
  const short = q('q-9', 'short', 'a.one'), mc = q('q-8', 'mc', 'a.one');
  const state = { questions: { 'q-9': { last_ts: daysAgo(1), last_score: 0.2 }, 'q-8': { last_ts: daysAgo(1), last_score: 0 } } };
  assert.equal(isEligible(short, state, config, now), false);
  assert.equal(isEligible(mc, state, config, now), true);
  state.questions['q-9'].last_ts = daysAgo(4);
  assert.equal(isEligible(short, state, config, now), true, 'after written_retry_days (default 3)');
});

test('a long question waits while its follow-ups are open, then for repeat_days', () => {
  const long = q('q-1', 'long', 'a.one');
  const drill = q('q-2', 'short', 'a.one', { drill_of: { question_id: 'q-1', point: 2 } });
  const state = { questions: { 'q-1': { last_ts: daysAgo(40), last_score: 0.6 } } };
  assert.equal(isEligible(long, state, config, now, openDrills([long, drill], state)), false, 'open follow-up blocks it');
  state.questions['q-2'] = { last_ts: daysAgo(1), last_score: 1 };
  assert.equal(isEligible(long, state, config, now, openDrills([long, drill], state)), true, 'follow-up answered, 40 days passed');
  state.questions['q-1'].last_ts = daysAgo(20);
  assert.equal(isEligible(long, state, config, now, openDrills([long, drill], state)), false, 'under repeat_days');
});

test('sessions ask follow-ups instead of the long question', () => {
  const qs = [q('q-1', 'long', 'a.one'), q('q-2', 'short', 'a.one', { drill_of: { question_id: 'q-1', point: 1 } }), q('q-3', 'mc', 'a.one')];
  const state = { questions: { 'q-1': { last_ts: daysAgo(40), last_score: 0.6 } }, concepts: { 'a.one': { attempts: 1, due_now: true, due: daysAgo(1), recall: 0.5 } } };
  const s = buildSession({ scope: parseScope('concept:a.one'), size: 3, concepts, questions: qs, state, config, now, random: seededRandom(1) });
  assert.deepEqual(s.items.map(i => i.question_id), ['q-2', 'q-3']);
});

test('archived content stays out unless asked for by name', () => {
  const focus = { v: 1, topics: { 'x/b': { archived: '2026-11-01' } }, concepts: { 'a.two': { archived: '2026-11-01' } } };
  assert.deepEqual(activeConceptsInScope(parseScope('all'), concepts, [], focus), ['a.one']);
  assert.deepEqual(activeConceptsInScope(parseScope('topic:x/b'), concepts, [], focus), ['b.one'], 'archived topic, asked for directly');
  assert.deepEqual(activeConceptsInScope(parseScope('topic:x/a'), concepts, [], focus), ['a.one'], 'archived concept stays out of its topic');
  assert.deepEqual(activeConceptsInScope(parseScope('concept:a.two'), concepts, [], focus), ['a.two']);
  const f = makeFocus(focus, concepts);
  assert.equal(f.conceptArchived('b.one'), true);
});

test('priority gives a topic a bigger share of the front of the queue', () => {
  const items = ['l1', 'l2', 'l3', 'h1', 'h2', 'h3'];
  const merged = weightedMerge(items, x => (x[0] === 'h' ? 3 : 1));
  assert.deepEqual(merged.slice(0, 4).filter(x => x[0] === 'h').length, 3);
  const focus = { v: 1, topics: { x: { priority: 'low' }, 'x/b': { priority: 'high' } }, concepts: {} };
  const f = makeFocus(focus, concepts);
  assert.equal(f.priorityOf('a.one'), 'low', 'inherited from the parent topic');
  assert.equal(f.priorityOf('b.one'), 'high', 'own setting wins');
});
