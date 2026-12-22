// End-to-end tests of the server against a temporary copy of the sample knowledge base, with a
// fake `claude` (fake-claude.js). Run with `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const kbRoot = path.join(here, 'sample-kb'); // a small DNS/TLS knowledge base used as test data
process.env.KB_CLAUDE = path.join(here, 'fake-claude.js');
const { createApp } = await import('../server/app.js');

let root, app, base;

async function copySample(dir) {
  for (const f of ['config.json', 'concepts.json']) await fs.copyFile(path.join(kbRoot, f), path.join(dir, f));
  await fs.cp(path.join(kbRoot, 'notes/networking'), path.join(dir, 'notes/networking'), { recursive: true });
  await fs.mkdir(path.join(dir, 'questions'), { recursive: true });
  await fs.copyFile(path.join(kbRoot, 'questions/pool.jsonl'), path.join(dir, 'questions/pool.jsonl'));
  // Turn automatic top-up off so tests decide when generate runs.
  const cfg = JSON.parse(await fs.readFile(path.join(dir, 'config.json'), 'utf8'));
  cfg.automation = { review: { enabled: true, idle_seconds: 3600 }, topup: { enabled: false }, rewrite_flagged: false };
  await fs.writeFile(path.join(dir, 'config.json'), JSON.stringify(cfg, null, 2));
}

async function call(method, p, body, headers = {}) {
  const res = await fetch(base + p, {
    method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
  return { status: res.status, data };
}
const GET = p => call('GET', p);
const POST = (p, b = {}) => call('POST', p, b);
const lines = async rel => (await fs.readFile(path.join(root, rel), 'utf8').catch(() => '')).split('\n').filter(Boolean).map(l => JSON.parse(l));

// Root-level after() hooks in Node 18 wait for the event loop to drain, which a listening
// server never does; inside a suite they run when the suite's tests finish.
describe('server', () => {
  before(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-test-'));
    await copySample(root);
    app = await createApp({ root });
    const addr = await app.listen(0);
    base = `http://127.0.0.1:${addr.port}`;
  });
  after(async () => { await app.close(); await fs.rm(root, { recursive: true, force: true }); });

  test('snapshot loads the sample knowledge base', async () => {
    const { status, data } = await GET('/api/kb');
    assert.equal(status, 200);
    assert.equal(data.concepts.length, 6);
    assert.deepEqual(data.errors, []);
    assert.equal(data.stats.totals.attempts, 0);
  });

  test('a written answer is graded automatically when the session ends', async () => {
    const { data: s } = await POST('/api/sessions', { scope: 'all', size: 8 });
    const item = s.items.find(i => i.question.type === 'short');
    assert.ok(item, 'session includes a short question');
    const { status, data } = await POST('/api/attempts', { question_id: item.question_id, session_id: s.id, response: 'Caches kept the old record.', confidence: 2, duration_ms: 1000, self_points: [0, 1] });
    assert.equal(status, 200);
    assert.equal(data.attempt.needs_review, true);
    assert.equal(data.grade.status, 'pending');
    const end = await POST(`/api/sessions/${s.id}/end`);
    assert.ok(end.data.jobs.some(j => j.kind === 'review'));
    await app.jobs.idle();
    const live = (await GET(`/api/sessions/${s.id}`)).data;
    const a = live.attempts.find(x => x.id === data.attempt.id);
    assert.equal(a.status, 'final');
    const n = item.question.key_points.length;
    assert.equal(a.score, Math.round((1 / n) * 10000) / 10000); // fake hits point 0 only; score computed by the server
    assert.equal(a.review.response, 'Caches kept the old record.');
    const review = (await lines('log/attempts.jsonl')).find(e => e.type === 'review');
    assert.equal(review.model, 'fake-model');
  });

  test('the server decides auto grades and rejects bad input', async () => {
    const { data: s } = await POST('/api/sessions', { scope: 'concept:dns.record-types', size: 5 });
    const mc = s.items.find(i => i.question.type === 'mc');
    const wrong = (mc.question.answer + 1) % mc.question.options.length;
    const r = await POST('/api/attempts', { question_id: mc.question_id, session_id: s.id, response: wrong, confidence: 3, auto_correct: true });
    assert.equal(r.data.attempt.auto_correct, false, 'client-sent auto_correct is ignored');
    assert.equal((await POST('/api/attempts', { question_id: mc.question_id, session_id: s.id, response: 99, confidence: 1 })).status, 400);
    assert.equal((await POST('/api/attempts', { question_id: 'q-9999', session_id: s.id, response: 0, confidence: 1 })).status, 404);
  });

  test('generate adds validated questions and rewrites flagged ones', async () => {
    const before = (await lines('questions/pool.jsonl')).length;
    assert.equal((await POST('/api/flags', { question_id: 'q-0002', reason: 'ambiguous' })).status, 200);
    const { data } = await POST('/api/generate', { topic: 'networking/dns', n: 2 });
    assert.equal(data.job.kind, 'generate');
    await app.jobs.idle();
    const job = app.jobs.get(data.job.id);
    assert.equal(job.status, 'done', job.error);
    const pool = await lines('questions/pool.jsonl');
    assert.equal(pool.length, before + 3);
    assert.equal(pool.at(-1).id, `q-${String(before + 3).padStart(4, '0')}`);
    const retire = (await lines('log/attempts.jsonl')).find(e => e.type === 'retire');
    assert.equal(retire.question_id, 'q-0002');
    assert.ok(job.log.some(l => l.includes('Reading')), 'tool calls are logged as progress');
  });

  test('a typed request becomes a quiz of concepts that exist, and the learner files say where they stand', async () => {
    const { status, data } = await POST('/api/compose', { request: 'ttl and record types' });
    assert.equal(status, 200, JSON.stringify(data));
    const { quiz } = data;
    assert.ok(quiz.filters.concepts.includes('dns.record-types'));
    assert.ok(!quiz.filters.concepts.includes('made.up'), 'unknown ids are dropped');
    assert.equal(quiz.filters.sources, undefined);
    const prev = (await POST('/api/session/preview', { ...quiz, scope: 'all' })).data;
    assert.deepEqual(prev.concepts, quiz.filters.concepts);
    assert.ok(prev.ready > 0);
    const { data: s } = await POST('/api/sessions', { ...quiz, scope: 'all' });
    assert.ok(s.items.every(i => quiz.filters.concepts.includes(i.concept_id)));
    assert.deepEqual((await POST('/api/compose', { request: 'zebras' })).data.quiz.filters.concepts, []);
    assert.equal((await POST('/api/compose', { request: ' ' })).status, 400);
    assert.equal((await POST('/api/session/preview', { filters: { concepts: ['nope'] } })).status, 400);

    const { data: { text } } = await GET('/api/learner?topic=networking/dns');
    assert.equal(await fs.readFile(path.join(root, 'derived/learner/networking/dns.md'), 'utf8'), text, 'the page shows the file Claude reads');
    const types = text.split('## ').find(x => x.includes('`dns.record-types`'));
    assert.match(types, /Has missed:/);
    assert.match(types, /Already asked, newest first:\n\n- \d{4}-\d\d-\d\d, mc, 0%/);
    assert.match(await fs.readFile(path.join(root, 'derived/learner/INDEX.md'), 'utf8'), /\[networking\/dns\]\(networking\/dns\.md\)/);
  });

  test('questions can be written for one quiz, for learning', async () => {
    const { data } = await POST('/api/generate', { concepts: ['dns.record-types'], n: 1, style: 'learn', request: 'records' });
    await app.jobs.idle();
    assert.equal(app.jobs.get(data.job.id).status, 'done', app.jobs.get(data.job.id).error);
    const q = (await lines('questions/pool.jsonl')).at(-1);
    assert.equal(q.style, 'learn');
    assert.deepEqual(q.concepts, ['dns.record-types']);
  });

  test('a pasted source is ingested through a draft that must be approved', async () => {
    const add = await POST('/api/sources', { kind: 'text', title: 'Widget Handbook', text: '# Widgets\n\nWidgets are small.', trust: 'primary', topic: 'tools/widgets' });
    assert.equal(add.status, 200);
    await app.jobs.idle();
    const { data: srcs } = await GET('/api/sources');
    const src = srcs.sources.find(s => s.title === 'Widget Handbook');
    assert.ok(src, 'source registered');
    assert.equal(src.id, 'widget-handbook');
    assert.equal(await fs.readFile(path.join(root, src.text), 'utf8'), '# Widgets\n\nWidgets are small.');

    const ing = await POST(`/api/sources/${src.id}/ingest`, { topic: 'tools/widgets' });
    assert.equal(ing.status, 200);
    await app.jobs.idle();
    const job = app.jobs.get(ing.data.job.id);
    assert.equal(job.status, 'done', job.error);
    const draftId = job.result.draft_id;
    const { data: { draft } } = await GET(`/api/drafts/${draftId}`);
    assert.deepEqual(draft.errors, []);
    assert.equal(draft.concepts.filter(c => c.status === 'new').length, 2);
    assert.ok(!(await GET('/api/kb')).data.concepts.some(c => c.id === 'widgets.core-idea'), 'nothing written before approval');

    const ok = await POST(`/api/drafts/${draftId}/approve`, { exclude: ['widgets.second-idea'], generate: 1 });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.deepEqual(ok.data.new_concepts, ['widgets.core-idea']);
    const kb = (await GET('/api/kb')).data;
    const c = kb.concepts.find(x => x.id === 'widgets.core-idea');
    assert.deepEqual(c.sources, ['widget-handbook']);
    assert.deepEqual(c.related, ['dns.ttl'], 'excluded concept removed from related');
    const note = await fs.readFile(path.join(root, 'notes/tools/widgets.md'), 'utf8');
    assert.match(note, /^---\ntopic: tools\/widgets\nconcepts: \[widgets.core-idea\]\nsources: \[widget-handbook\]\n---/);
    assert.deepEqual(kb.errors, []);

    await app.jobs.idle(); // the generate queued by approval
    const q = (await lines('questions/pool.jsonl')).at(-1);
    assert.deepEqual(q.concepts, ['widgets.core-idea']);
    assert.deepEqual(q.sources, ['widget-handbook'], 'sources derived from the cited section');
    const prev = (await POST('/api/session/preview', { scope: 'source:widget-handbook', size: 5 })).data;
    assert.equal(prev.ready, 1);
    assert.equal((await POST(`/api/drafts/${draftId}/approve`, {})).status, 409, 'a draft is approved once');
  });

  test('an attachment is read and added in one go, and can be undone', async () => {
    const { data } = await POST('/api/attach', { items: [{ text: '# Rocket flight basics\n\nRockets push gas out.' }], request: 'check I understood this' });
    await app.jobs.idle();
    const study = app.jobs.list().find(j => j.kind === 'study' && j.params.attach.id === data.id);
    assert.equal(study.status, 'done', study.error);
    assert.equal(study.result.approved, true, JSON.stringify(study.result));
    assert.equal(study.result.questions, 2, 'the question with a bad note anchor is rejected');
    const prev = (await POST('/api/session/preview', { filters: { concepts: study.result.concepts, style: 'learn' } })).data;
    assert.equal(prev.ready, 2);
    assert.equal(app.jobs.list().filter(j => j.kind === 'ingest' && j.params.attach?.id === data.id).length, 1, 'the rest is read once, in the background');

    const undo = await POST(`/api/attach/${data.id}/undo`);
    assert.deepEqual(undo.data, { concepts: 2, questions: 2 });
    const kb = (await GET('/api/kb')).data;
    assert.ok(study.result.concepts.every(c => kb.concept_state[c].archived));
    assert.deepEqual(kb.errors, []);
    assert.equal((await POST('/api/session/preview', { filters: { concepts: study.result.concepts } })).data.ready, 0);
    assert.equal((await POST('/api/attach/nope/undo')).status, 404);
    assert.equal((await POST('/api/attach', { items: [{ url: 'file:///etc/passwd' }] })).status, 400);
  });

  test('an attachment with any warning waits for the learner', async () => {
    const { data } = await POST('/api/attach', { items: [{ text: '# Kites\n\nKites fly.' }], request: 'messy', once: true });
    await app.jobs.idle();
    const { result } = app.jobs.list().find(j => j.kind === 'study' && j.params.attach.id === data.id);
    assert.equal(result.approved, false);
    assert.match(result.check.join(), /cites none/);
    assert.ok(!(await GET('/api/kb')).data.concepts.some(c => c.id === 'kites.core-idea'));
    const ok = await POST(`/api/drafts/${result.draft_id}/approve`, {});
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    const kb = (await GET('/api/kb')).data;
    assert.ok(kb.concept_state['kites.core-idea'].archived, 'just this once: kept out of daily review');
    assert.equal((await POST('/api/session/preview', { filters: { concepts: ok.data.concepts } })).data.ready, 2, 'but still there by name');
  });

  test('related sources are ingested together in one call', async () => {
    for (const title of ['Gadget Guide', 'Gadget FAQ']) await POST('/api/sources', { kind: 'text', title, text: `# ${title}\n\nGadgets.` });
    await app.jobs.idle();
    const { data } = await POST('/api/ingest', { source_ids: ['gadget-guide', 'gadget-faq'], topic: 'tools/gadgets' });
    assert.equal(data.job.kind, 'ingest');
    assert.equal(data.job.title, 'Ingest gadget-guide + gadget-faq');
    await app.jobs.idle();
    const job = app.jobs.get(data.job.id);
    assert.equal(job.status, 'done', job.error);
    const { data: { draft } } = await GET(`/api/drafts/${job.result.draft_id}`);
    assert.deepEqual(draft.source_ids, ['gadget-guide', 'gadget-faq']);
    assert.deepEqual(draft.errors, []);
    // Each concept is attributed to the sources its own section cites.
    assert.deepEqual(draft.concepts.find(c => c.id === 'gadgets.core-idea').sources, ['gadget-guide']);
    assert.deepEqual(draft.concepts.find(c => c.id === 'gadgets.second-idea').sources, ['gadget-faq']);
    assert.equal((await POST(`/api/drafts/${draft.id}/approve`, {})).status, 200);
    const srcs = (await GET('/api/sources')).data.sources;
    const guide = srcs.find(x => x.id === 'gadget-guide'), faq = srcs.find(x => x.id === 'gadget-faq');
    assert.deepEqual(guide.ingests[0].with, ['gadget-faq']);
    assert.deepEqual(faq.ingests[0].concepts, ['gadgets.second-idea']);
    const note = await fs.readFile(path.join(root, 'notes/tools/gadgets.md'), 'utf8');
    assert.match(note, /sources: \[gadget-guide, gadget-faq\]/);
    // Unknown sources and empty lists are refused.
    assert.equal((await POST('/api/ingest', { source_ids: ['gadget-guide', 'nope'], topic: 'tools/gadgets' })).status, 404);
    assert.equal((await POST('/api/ingest', { source_ids: [], topic: 'tools/gadgets' })).status, 400);
  });

  test('Claude chooses the topic when none is given', async () => {
    await POST('/api/sources', { kind: 'text', title: 'Sprocket Primer', text: '# Sprockets\n\nToothed.' });
    await app.jobs.idle();
    const { data } = await POST('/api/ingest', { source_ids: ['sprocket-primer'] });
    assert.equal(data.job.params.topic, undefined);
    await app.jobs.idle();
    const job = app.jobs.get(data.job.id);
    assert.equal(job.status, 'done', job.error);
    assert.match(job.summary, /under tools\/sprocket/);
    const { data: { draft } } = await GET(`/api/drafts/${job.result.draft_id}`);
    assert.equal(draft.topic_mode, 'auto');
    assert.deepEqual(draft.topics.map(t => [t.topic, t.status]), [['tools/sprocket', 'new']]);
    assert.deepEqual(draft.errors, []);
    assert.ok(job.log.length);
    assert.equal((await POST(`/api/drafts/${draft.id}/approve`, {})).status, 200);
    assert.equal((await GET('/api/sources/sprocket-primer')).data.source.ingests[0].topic, 'tools/sprocket');
    // A malformed topic is refused before any Claude call.
    assert.equal((await POST('/api/ingest', { source_ids: ['sprocket-primer'], topic: 'Tools/Sprockets!' })).status, 400);
    assert.equal((await POST('/api/ingest', { source_ids: ['sprocket-primer'], topic: 'sprockets' })).status, 400);
  });

  test('a usage limit pauses Claude work until it resets, then resumes', async () => {
    const flag = path.join(root, 'limit-once');
    await fs.writeFile(flag, '');
    process.env.FAKE_CLAUDE_LIMIT = flag;
    try {
      const { data } = await POST('/api/generate', { topic: 'networking/dns', n: 1 });
      await new Promise(r => setTimeout(r, 400));
      const mid = (await GET('/api/usage')).data;
      assert.ok(mid.paused_until, 'paused while the limit is in force');
      assert.equal(mid.limits.find(l => l.type === 'five_hour').status, 'rejected');
      assert.equal(app.jobs.get(data.job.id).status, 'queued', 'requeued, not failed');
      await app.jobs.idle();
      const job = app.jobs.get(data.job.id);
      assert.equal(job.status, 'done', job.error);
      assert.equal(job.limit_waits, 1);
      assert.ok(job.log.some(l => l.includes('paused: Claude usage limit reached')));
      const after = (await GET('/api/usage')).data;
      assert.equal(after.paused_until, null);
      assert.equal(after.limits.find(l => l.type === 'five_hour').status, 'allowed');
      const last5h = after.app.find(w => w.label === 'Last 5 hours');
      assert.ok(last5h.jobs >= 1 && last5h.tokens >= 150 && last5h.by_kind.generate);
    } finally { delete process.env.FAKE_CLAUDE_LIMIT; }
  });

  test('automatic top-ups are skipped near a usage limit', async () => {
    const snap = await app.store.snapshot({ fresh: true });
    const cfg = { topup: { enabled: true, min_ready: 1000, n: 2, cooldown_hours: 0 }, rewrite_flagged: false, save_quota: true };
    app.usage.record({ rateLimitType: 'seven_day', status: 'allowed_warning', resetsAt: Math.ceil(Date.now() / 1000) + 86400 });
    assert.deepEqual(app.automation.topup(['networking/dns'], snap, cfg), []);
    app.usage.record({ rateLimitType: 'seven_day', status: 'allowed', resetsAt: Math.ceil(Date.now() / 1000) + 86400 });
    const queued = app.automation.topup(['networking/dns'], snap, cfg);
    assert.equal(queued.length, 1);
    app.jobs.cancel(queued[0].id);
    await app.jobs.idle();
  });

  test('missed points of a long answer become follow-up questions', async () => {
    const s = { id: 'long-session' };
    const question = (await lines('questions/pool.jsonl')).find(q => q.type === 'long');
    const item = { question, question_id: question.id };
    const n = item.question.key_points.length;
    await POST('/api/attempts', { question_id: item.question_id, session_id: s.id, response: '- lower the TTL first', confidence: 2, self_points: [0] });
    await POST(`/api/sessions/${s.id}/end`);
    await app.jobs.idle();
    const pool = await lines('questions/pool.jsonl');
    const drills = pool.filter(q => q.drill_of?.question_id === item.question_id);
    assert.equal(drills.length, n - 1, 'one follow-up per missed point');
    assert.deepEqual(drills.map(d => d.drill_of.point), [...Array(n).keys()].slice(1));
    for (const d of drills) {
      assert.equal(d.generator, 'claude-review');
      assert.deepEqual(d.concepts, [item.question.key_points[d.drill_of.point].concept]);
    }
    const live = (await GET(`/api/sessions/${s.id}`)).data.attempts[0];
    assert.equal(live.review.follow_ups.length, n - 1);
    // The next session asks the follow-ups, not the long question again.
    const next = (await POST('/api/sessions', { scope: 'concept:dns.migration', size: 20 })).data;
    assert.ok(!next.items.some(i => i.question_id === item.question_id));
    assert.ok(!next.items.some(i => i.question.drill_of), 'a follow-up rests on the day it was written');
    assert.ok(next.fixes.some(f => f.question.id === item.question_id && f.missed.length), 'the miss comes back as something to fix');
    assert.deepEqual((await GET('/api/kb')).data.errors, []);
  });

  test('a miss is taught, then rests: lesson events, streak and tutor', async () => {
    const pool = await lines('questions/pool.jsonl');
    const mc = pool.find(q => q.type === 'mc');
    const { data: at } = await POST('/api/attempts', { question_id: mc.id, session_id: 'fix-session', response: (mc.answer + 1) % 4, confidence: 2 });
    assert.equal(at.fix.attempt_id, at.attempt.id);
    assert.ok(at.fix.lesson.length > 0, 'the note section comes with it');
    const concept = at.fix.concepts[0];
    const before = (await GET('/api/kb')).data;
    assert.equal(before.concept_state[concept].gap.attempt_id, at.attempt.id);

    const asked = (await POST('/api/sessions', { scope: 'all', size: 50 })).data;
    assert.ok(!asked.items.some(i => i.question.concepts.includes(concept)), 'never quizzed while the gap is open');

    const turn = await POST('/api/tutor', { attempt_id: at.attempt.id, ask: 'explain', turns: [{ role: 'learner', text: 'help' }] });
    assert.equal(turn.status, 200, JSON.stringify(turn.data));
    assert.ok(turn.data.reply && turn.data.question);
    const many = Array.from({ length: 7 }, () => ({ role: 'learner', text: 'x' }));
    assert.equal((await POST('/api/tutor', { attempt_id: at.attempt.id, ask: 'chat', turns: many })).status, 400);

    assert.equal((await POST('/api/lessons', { attempt_id: at.attempt.id, outcome: 'fixed' })).status, 400, 'a fix needs a say-back');
    const { data: done } = await POST('/api/lessons', { attempt_id: at.attempt.id, outcome: 'fixed', response: 'In my words.' });
    assert.equal(done.streak.today_count, before.stats.streak.today_count + 1);
    const after = (await GET('/api/kb')).data;
    assert.equal(after.concept_state[concept].gap, null);
    assert.ok(Date.parse(after.concept_state[concept].rest_until) > Date.now());
    assert.equal(after.concept_state[concept].due, before.concept_state[concept].due, 'the schedule does not move');
    assert.deepEqual(after.errors, []);
  });

  test('grading does not wait for a long generate job', async () => {
    let release;
    const hold = new Promise(r => { release = r; });
    app.jobs.register('slow', { lane: 'claude', title: () => 'slow', run: () => hold.then(() => ({ summary: 'ok' })) });
    const slow = app.jobs.enqueue('slow');
    const short = (await lines('questions/pool.jsonl')).find(q => q.type === 'short');
    await POST('/api/attempts', { question_id: short.id, session_id: 'lane', response: 'x', confidence: 1, self_points: [] });
    const { data } = await POST('/api/review');
    while (!app.jobs.get(data.job.id).finished) await new Promise(r => setTimeout(r, 10));
    assert.equal(app.jobs.get(slow.id).status, 'running');
    release();
    await app.jobs.idle();
  });

  test('archived topics leave All-topics sessions; priority is saved', async () => {
    assert.equal((await call('PUT', '/api/focus', { topic: 'networking/tls', archived: true })).status, 200);
    assert.equal((await call('PUT', '/api/focus', { topic: 'networking/dns', priority: 'high' })).status, 200);
    const kb = (await GET('/api/kb')).data;
    assert.ok(kb.focus.topics['networking/tls'].archived);
    assert.equal(kb.supply['networking/tls'].archived, true);
    assert.equal(kb.stats.topics['networking/dns'].priority, 'high');
    const all = (await POST('/api/sessions', { scope: 'all', size: 50 })).data;
    assert.ok(!all.items.some(i => i.topic === 'networking/tls'), 'archived topic left out');
    const direct = (await POST('/api/sessions', { scope: 'topic:networking/tls', size: 5 })).data;
    assert.ok(direct.items.length > 0, 'still quizzable when asked for');
    assert.equal((await call('PUT', '/api/focus', { topic: 'networking/tls', archived: false })).status, 200);
    assert.equal((await call('PUT', '/api/focus', { topic: 'networking/nope', archived: true })).status, 400);
    assert.equal((await call('PUT', '/api/focus', { concept: 'dns.ttl', archived: true })).status, 200);
    assert.equal((await GET('/api/kb')).data.concept_state['dns.ttl'].archived, true);
    await call('PUT', '/api/focus', { concept: 'dns.ttl', archived: false });
  });

  test('a disputed grade is re-graded once more, and a flawed rubric is flagged', async () => {
    const s = { id: 'dispute-session' };
    const pool = await lines('questions/pool.jsonl');
    const question = pool.find(q => q.type === 'short' && !q.drill_of);
    const item = { question, question_id: question.id };
    const n = item.question.key_points.length;
    const { data: at } = await POST('/api/attempts', { question_id: item.question_id, session_id: s.id, response: 'An answer.', confidence: 2, self_points: [0, 1] });
    await POST(`/api/sessions/${s.id}/end`);
    await app.jobs.idle();
    const before = (await GET(`/api/sessions/${s.id}`)).data.attempts[0];
    assert.equal(before.score, Math.round((1 / n) * 10000) / 10000);

    const d = await POST(`/api/reviews/${at.attempt.id}/dispute`, { note: 'My caveat is valid too.' });
    assert.equal(d.data.job.title, 'Re-grade a disputed answer');
    await app.jobs.idle();
    const after = (await GET(`/api/sessions/${s.id}`)).data.attempts[0];
    // All but the last point hit, the last partial (half): the newest review counts.
    assert.equal(after.score, Math.round(((n - 1 + 0.5) / n) * 10000) / 10000);
    assert.equal(after.review.dispute, 'My caveat is valid too.');
    assert.deepEqual(after.review.points_partial, [n - 1]);
    const flag = (await lines('log/attempts.jsonl')).filter(e => e.type === 'flag' && e.question_id === item.question_id).at(-1);
    assert.match(flag.note, /^Rubric: /);
    assert.equal((await GET(`/api/questions?ids=${item.question_id}`)).data.meta[item.question_id].flagged, true, 'out of rotation until rewritten');
    // Re-grading a period covers answers that already have a grade.
    const rg = await POST('/api/regrade', { days: 1 });
    await app.jobs.idle();
    const job = app.jobs.get(rg.data.job.id);
    assert.equal(job.status, 'done', job.error);
    assert.match(job.summary, /^Re-graded \d+ answer/);
    assert.ok((await lines('log/attempts.jsonl')).some(e => e.type === 'review' && e.regrade));
    assert.equal((await POST('/api/reviews/nope/dispute', {})).status, 404);
  });

  test('plan stores parts on the source', async () => {
    const { data } = await POST('/api/sources/widget-handbook/plan', {});
    await app.jobs.idle();
    assert.equal(app.jobs.get(data.job.id).status, 'done');
    const { data: s } = await GET('/api/sources/widget-handbook');
    assert.deepEqual(s.source.plan.parts.map(p => p.id), ['p01', 'p02']);
  });

  test('paths cannot escape the knowledge base', async () => {
    assert.equal((await GET('/api/notes?path=notes/../config.json')).status, 400);
    assert.equal((await GET('/%2e%2e/config.json')).status, 404);
    assert.equal((await GET('/api/sources/widget-handbook/text?file=config.json')).status, 400);
  });

  test('a draft that no longer fits the knowledge base is not approved', async () => {
    await POST('/api/sources', { kind: 'text', title: 'Stale Notes', text: '# Stale\n\nText.', topic: 'tools/stale' });
    await app.jobs.idle();
    const ing = await POST('/api/sources/stale-notes/ingest', { topic: 'tools/stale' });
    await app.jobs.idle();
    const draftId = app.jobs.get(ing.data.job.id).result.draft_id;
    // Meanwhile a Claude Code session writes notes/tools/stale.md with a heading a concept points
    // to. The draft rewrites that note without the heading.
    await fs.mkdir(path.join(root, 'notes/tools'), { recursive: true });
    await fs.writeFile(path.join(root, 'notes/tools/stale.md'),
      '---\ntopic: tools/stale\nconcepts: [stale.kept]\nsources: [stale-notes]\n---\n# Stale\n\n## Kept heading\n\nText [@stale-notes].\n');
    const doc = JSON.parse(await fs.readFile(path.join(root, 'concepts.json'), 'utf8'));
    doc.concepts.push({ id: 'stale.kept', title: 'Kept', topic: 'tools/stale', related: [], note: 'notes/tools/stale.md#kept-heading', sources: ['stale-notes'] });
    await fs.writeFile(path.join(root, 'concepts.json'), JSON.stringify(doc, null, 2));
    assert.deepEqual((await GET('/api/kb')).data.errors, []);

    const r = await POST(`/api/drafts/${draftId}/approve`, {});
    assert.equal(r.status, 409);
    assert.ok(r.data.details.some(e => e.includes('#kept-heading')), JSON.stringify(r.data.details));
    assert.match(await fs.readFile(path.join(root, 'notes/tools/stale.md'), 'utf8'), /## Kept heading/, 'the note was not overwritten');
    assert.equal((await GET(`/api/drafts/${draftId}`)).data.draft.status, 'pending');
  });

  test('every page address serves the shell; unchanged files answer 304', async () => {
    for (const p of ['quiz', 'dashboard', 'library', 'activity', 'settings', 'note']) {
      const r = await fetch(`${base}/${p}.html?x=1`);
      assert.equal(r.status, 200);
      assert.match(await r.text(), /shell\.js/);
    }
    const js = await fetch(`${base}/shell.js`);
    await js.text();
    const again = await fetch(`${base}/shell.js`, { headers: { 'If-None-Match': js.headers.get('etag') } });
    assert.equal(again.status, 304);
    const kb = await fetch(`${base}/api/kb`);
    assert.equal(kb.headers.get('content-encoding'), 'gzip');
    assert.ok((await kb.json()).concepts.length);
  });

  test('without a token, only localhost Host names are served (DNS rebinding)', async () => {
    const status = host => new Promise((resolve, reject) => {
      http.get(`${base}/api/kb`, { headers: { Host: host } }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
    });
    assert.equal(await status(`evil.example:${new URL(base).port}`), 403);
    assert.equal(await status(`localhost:${new URL(base).port}`), 200);
  });

  test('writes from another origin are refused', async () => {
    const r = await call('POST', '/api/review', {}, { Origin: 'https://evil.example' });
    assert.equal(r.status, 403);
  });

  test('a token, when set, is required', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-test-'));
    await copySample(dir);
    const locked = await createApp({ root: dir, token: 'secret-token' });
    const { port } = await locked.listen(0);
    try {
      assert.equal((await fetch(`http://127.0.0.1:${port}/api/kb`)).status, 401);
      assert.equal((await fetch(`http://127.0.0.1:${port}/api/kb`, { headers: { Authorization: 'Bearer secret-token' } })).status, 200);
      const login = await fetch(`http://127.0.0.1:${port}/login?token=secret-token`, { redirect: 'manual' });
      assert.equal(login.status, 302);
      assert.match(login.headers.get('set-cookie'), /kb_token=secret-token; HttpOnly/);
    } finally { await locked.close(); await fs.rm(dir, { recursive: true, force: true }); }
  });
});
