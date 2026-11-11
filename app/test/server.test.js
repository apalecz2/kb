// End-to-end tests of the server against a temporary copy of the sample knowledge base, with a
// fake `claude` (fake-claude.js). Run with `npm test`.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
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
    const prev = (await GET('/api/session/preview?scope=source:widget-handbook&size=5')).data;
    assert.equal(prev.ready, 1);
    assert.equal((await POST(`/api/drafts/${draftId}/approve`, {})).status, 409, 'a draft is approved once');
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
