// Learning from misses: gaps, rest after a fix, session limits, and what counts toward the streak.
process.env.TZ = process.env.TZ || 'America/New_York';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replay, REST_DAYS } from '../core/replay.js';
import { buildSession, parseScope } from '../core/select.js';
import { seededRandom, isoLocal } from '../core/util.js';

const now = new Date('2026-12-20T12:00:00-05:00');
const ago = (d, base = now) => isoLocal(new Date(base - d * 86400e3));
const concept = id => ({ id, title: id, topic: 'x/t', related: [], note: 'notes/x/t.md#a' });
const mc = (id, concepts, extra = {}) => ({ id, type: 'mc', concepts, options: ['a', 'b'], answer: 0, prompt: id, ...extra });
const attempt = (id, q, ok, d) => ({ type: 'attempt', id, question_id: q, session_id: 's', ts: ago(d), response: ok ? 0 : 1, auto_correct: ok, needs_review: false, confidence: 2 });
const lesson = (id, attempt_id, d, outcome = 'fixed', response = 'mine') => ({ type: 'lesson', id, attempt_id, concept_id: 'a.one', outcome, response, ts: ago(d) });
const config = { streak_threshold: 2 };
const run = (events, concepts = [concept('a.one'), concept('a.two')], questions = [mc('q1', ['a.one']), mc('q2', ['a.two']), mc('q3', ['a.one', 'a.two'])]) =>
  ({ concepts, questions, ...replay({ config, concepts, questions, events, now }) });
const session = (k, o = {}) => buildSession({ scope: parseScope(o.scope ?? 'all'), size: o.size ?? 10, concepts: k.concepts, questions: k.questions, state: k.state, config, now, random: seededRandom(1) });

test('an open gap is taught, not asked, including through a question it shares', () => {
  const k = run([attempt('t1', 'q1', false, 5)]);
  assert.equal(k.state.concepts['a.one'].gap.attempt_id, 't1');
  const s = session(k);
  assert.deepEqual(s.items.map(i => i.question_id), ['q2'], 'q3 also covers a.one');
  assert.deepEqual(s.fixes.map(f => f.attempt_id), ['t1']);
});

test('a fixed concept rests, then comes back; a failed recall reopens the gap', () => {
  const rests = run([attempt('t1', 'q1', false, 1.1), lesson('l1', 't1', 1)]);
  assert.equal(rests.state.concepts['a.one'].gap, null);
  assert.ok(!session(rests).items.some(i => i.concept_id === 'a.one'));
  assert.equal(session(rests).fixes.length, 0);
  const back = run([attempt('t1', 'q1', false, REST_DAYS + 1), lesson('l1', 't1', REST_DAYS + 0.5)]);
  assert.ok(session(back).items.some(i => i.concept_id === 'a.one'));
  const reopened = run([attempt('t1', 'q1', false, 5), lesson('l1', 't1', 4.9), lesson('l2', 't1', 4.8, 'skipped')]);
  assert.ok(reopened.state.concepts['a.one'].gap);
});

test('a fix counts once toward the streak, a skip never; schedule and accuracy do not move', () => {
  const base = [attempt('t1', 'q1', false, 0.1)];
  const plain = run(base), fixed = run([...base, lesson('l1', 't1', 0.05), lesson('l2', 't1', 0.04)]), skipped = run([...base, lesson('l1', 't1', 0.05, 'skipped')]);
  assert.equal(plain.stats.streak.today_met, false);
  assert.equal(fixed.stats.streak.today_count, 2);
  assert.equal(fixed.stats.streak.today_met, true);
  assert.equal(skipped.stats.streak.today_count, 1);
  assert.equal(run([...base, lesson('l1', 't1', 0.05, 'fixed', ' ')]).stats.streak.today_count, 1, 'nothing written, nothing earned');
  for (const k of ['due', 'stability', 'difficulty', 'history']) assert.deepEqual(fixed.state.concepts['a.one'][k], plain.state.concepts['a.one'][k]);
  assert.deepEqual(fixed.stats.accuracy, plain.stats.accuracy);
});

test('recently missed concepts fill at most a fifth of a session, follow-ups at most two', () => {
  const ids = Array.from({ length: 20 }, (_, i) => `a.c${i}`);
  const concepts = ids.map(concept);
  const questions = ids.flatMap(id => [mc(`q-${id}`, [id]), mc(`r-${id}`, [id])]);
  // Ten concepts missed 5 days ago and answered right since.
  const events = ids.slice(0, 10).flatMap((id, i) => [attempt(`m${i}`, `q-${id}`, false, 5), attempt(`k${i}`, `r-${id}`, true, 4)]);
  const k = run(events, concepts, [...questions, ...ids.map(id => mc(`s-${id}`, [id]))]);
  const s = session(k);
  assert.equal(s.items.filter(i => ids.indexOf(i.concept_id) < 10).length, 2);
  assert.equal(s.items.length, 10);

  const drills = ids.slice(10).map((id, i) => mc(`d-${id}`, [id], { drill_of: { question_id: 'q-a.c0', point: i }, created: '2026-12-10' }));
  const d = session(run([], concepts, [...questions, ...drills]));
  assert.equal(d.items.filter(i => i.question_id.startsWith('d-')).length, 2);
  const today = session(run([], concepts, [...questions, ...drills.map(x => ({ ...x, created: '2026-12-20' }))]));
  assert.equal(today.items.filter(i => i.question_id.startsWith('d-')).length, 0, 'written today');
});

test('a concept missed again and again gets an easier question next', () => {
  const q = [mc('q1', ['a.one']), { id: 'long', type: 'long', concepts: ['a.one'], key_points: [{ point: 'p', concept: 'a.one' }] }, mc('q9', ['a.one'])];
  const ev = [attempt('t1', 'q1', false, 12), attempt('t2', 'q1', false, 11), attempt('t3', 'q1', false, 10), lesson('l1', 't3', 9)];
  const k = run(ev, [concept('a.one')], q);
  assert.equal(k.state.concepts['a.one'].stuck, true);
  assert.equal(session(k, { size: 1 }).items[0].question_id, 'q9');
});

test('labels say how ready a concept is, and the question type follows', () => {
  const kp = [{ point: 'p', concept: 'a.one' }];
  const qs = [mc('q1', ['a.one']), mc('q4', ['a.one']), { id: 'sh', type: 'short', concepts: ['a.one'], key_points: kp }, { id: 'sh2', type: 'short', concepts: ['a.one'], key_points: kp }, { id: 'lo', type: 'long', concepts: ['a.one'], key_points: kp }];
  const written = (id, q, d) => ({ type: 'attempt', id, question_id: q, session_id: 's', ts: ago(d), response: 'x', self_points: [0], needs_review: true, confidence: 2 });
  const at = events => { const k = run(events, [concept('a.one')], qs); return [k.state.concepts['a.one'].label, session(k, { size: 1 }).items[0]?.question_id]; };
  assert.deepEqual([at([])[0], ['q1', 'q4'].includes(at([])[1])], ['new', true]);
  assert.deepEqual(at([attempt('t1', 'q1', false, 1)]), ['gap', undefined]);
  assert.equal(at([attempt('t1', 'q1', false, 5), lesson('l1', 't1', 4)])[0], 'rusty', 'fixed, but not proven yet');
  assert.ok(['sh', 'sh2'].includes(at([attempt('t1', 'q1', true, 1)])[1]), 'solid: say it briefly');
  assert.equal(at([attempt('t1', 'q1', true, 1)])[0], 'solid');
  assert.deepEqual(at([written('t1', 'sh', 1)]), ['ready', 'lo']);
});

test('sessions open with quick questions on new or rusty concepts', () => {
  const ids = Array.from({ length: 8 }, (_, i) => `a.w${i}`);
  const s = session(run([], ids.map(concept), ids.map((id, i) => (i < 6 ? mc(`q${i}`, [id]) : { id: `q${i}`, type: 'short', concepts: [id], key_points: [] }))));
  assert.deepEqual(s.items.map(i => !!i.warmup), [true, true, true, true, false, false, false, false]);
});
