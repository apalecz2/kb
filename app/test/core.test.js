// Fixture tests for the core logic (replay, grading, scheduling, session building).
// Each fixtures/<name>/ holds config.json, concepts.json, pool.jsonl, attempts.jsonl and
// expected.json. expected.json is a deep subset: every value it lists must match exactly.
// These fixtures pin the behaviour down, so a port of core/ to another language can use them as
// its test suite. Run with `npm test`.
process.env.TZ = process.env.TZ || 'America/New_York';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replay } from '../core/replay.js';
import { buildSession, parseScope } from '../core/select.js';
import { validate } from '../core/schema.js';
import { seededRandom } from '../core/util.js';

const here = dirname(fileURLToPath(import.meta.url));
const schemaDir = join(here, '../schemas');
const schema = n => JSON.parse(readFileSync(join(schemaDir, `${n}.schema.json`), 'utf8'));
const jsonl = p => readFileSync(p, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));

function subset(expected, actual, path, fails) {
  if (expected && typeof expected === 'object') {
    if (actual == null || typeof actual !== 'object') { fails.push(`${path}: expected object, got ${JSON.stringify(actual)}`); return; }
    for (const [k, v] of Object.entries(expected)) subset(v, actual[k], `${path}.${k}`, fails);
  } else if (typeof expected === 'number' && typeof actual === 'number') {
    if (Math.abs(expected - actual) > 1e-6) fails.push(`${path}: expected ${expected}, got ${actual}`);
  } else if (expected !== actual) fails.push(`${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const dir = join(here, 'fixtures');
for (const name of readdirSync(dir)) test(`fixture ${name}`, () => {
  const f = p => join(dir, name, p);
  const config = JSON.parse(readFileSync(f('config.json'), 'utf8'));
  const concepts = JSON.parse(readFileSync(f('concepts.json'), 'utf8')).concepts;
  const questions = jsonl(f('pool.jsonl'));
  const events = jsonl(f('attempts.jsonl'));
  const expected = JSON.parse(readFileSync(f('expected.json'), 'utf8'));
  const fails = [];
  for (const q of questions) for (const e of validate(schema('question'), q)) fails.push(`fixture question ${q.id} ${e}`);
  for (const ev of events) for (const e of validate(schema('event'), ev)) fails.push(`fixture event ${ev.id} ${e}`);

  process.env.TZ = expected.tz ?? 'America/New_York';
  const now = new Date(expected.now);
  const { state, stats, issues } = replay({ config, concepts, questions, events, now });
  if (issues.length) fails.push(`replay issues: ${issues.join('; ')}`);
  if (expected.stats) subset(expected.stats, stats, 'stats', fails);
  if (expected.state) subset(expected.state, state, 'state', fails);

  for (const [i, s] of (expected.sessions ?? []).entries()) {
    const res = buildSession({ scope: parseScope(s.scope), size: s.size, concepts, questions, state, config, now, random: seededRandom(42) });
    const ids = res.items.map(x => x.question_id);
    if (s.items) subset(s.items, ids, `session[${i}].items`, fails);
    if (s.items && s.items.length !== ids.length) fails.push(`session[${i}]: expected ${s.items.length} items, got ${ids.join(',')}`);
    if (s.items_count != null && ids.length !== s.items_count) fails.push(`session[${i}]: expected ${s.items_count} items, got ${ids.join(',')}`);
    if (s.shortage) subset(s.shortage, res.shortage, `session[${i}].shortage`, fails);
  }

  // Determinism: replaying twice gives identical output.
  const again = replay({ config, concepts, questions, events, now });
  if (JSON.stringify(again.state) !== JSON.stringify(state)) fails.push('replay is not deterministic');

  assert.deepEqual(fails, []);
});
