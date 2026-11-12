// Streak repair and freezes (core/replay.js computeStreak).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeStreak } from '../core/replay.js';

const days = counts => Object.fromEntries(Object.entries(counts).map(([d, n]) => [d, { attempts: n }]));

test('a missed day with no repair and no freeze breaks the streak; best is kept', () => {
  const s = computeStreak(days({ '2026-10-01': 3, '2026-10-02': 3, '2026-10-03': 0, '2026-10-06': 3 }), '2026-10-06', 3, { freeze_every: 0 });
  assert.equal(s.status['2026-10-03'], 'missed');
  assert.equal(s.current, 1);
  assert.equal(s.best, 2);
});

test('surplus within the window repairs; after the window it does not', () => {
  const late = computeStreak(days({ '2026-10-01': 3, '2026-10-02': 0, '2026-10-05': 6 }), '2026-10-05', 3, { freeze_every: 0 });
  assert.equal(late.status['2026-10-02'], 'missed', 'surplus 3 days later is outside the 2-day window');
  const inTime = computeStreak(days({ '2026-10-01': 3, '2026-10-02': 0, '2026-10-03': 6 }), '2026-10-03', 3, { freeze_every: 0 });
  assert.equal(inTime.status['2026-10-02'], 'repaired');
  assert.equal(inTime.current, 3);
  assert.equal(inTime.repair, null);
});

test('one surplus repairs one missed day, earliest first', () => {
  const s = computeStreak(days({ '2026-10-01': 3, '2026-10-02': 0, '2026-10-03': 0, '2026-10-04': 6 }), '2026-10-04', 3, { freeze_every: 0 });
  assert.equal(s.status['2026-10-02'], 'repaired', 'the earliest missed day takes the surplus of the 4th');
  assert.equal(s.status['2026-10-03'], 'pending', 'nothing left for the 3rd, but its window is still open');
  assert.deepEqual(s.repair, { day: '2026-10-03', deadline: '2026-10-05', more_today: 3, pending_days: 1 });
});

test('repair and freezes can be switched off', () => {
  const s = computeStreak(days({ '2026-10-01': 3, '2026-10-02': 0, '2026-10-03': 9 }), '2026-10-03', 3, { repair_window_days: 0, freeze_every: 0 });
  assert.equal(s.status['2026-10-02'], 'missed');
  assert.equal(s.current, 1);
  assert.equal(s.freezes, 0);
  assert.equal(s.repair, null);
});

test('today not yet met never breaks the streak, and says how much repair needs', () => {
  const s = computeStreak(days({ '2026-10-01': 3, '2026-10-02': 1, '2026-10-03': 1 }), '2026-10-03', 3, { freeze_every: 0 });
  assert.equal(s.status['2026-10-03'], 'open');
  assert.equal(s.current, 1);
  // Yesterday is 2 short: reach 3 today, plus 2 more.
  assert.deepEqual(s.repair, { day: '2026-10-02', deadline: '2026-10-04', more_today: 4, pending_days: 1 });
});
