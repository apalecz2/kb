// The claude-runner client against a small stand-in HTTP server.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { runClaude, claudeReady } from '../server/claude.js';

const OK = { structured: { answer: 42 }, result: '', model: 'm', cost_usd: 0.5, duration_ms: 7, usage: { input_tokens: 2, output_tokens: 3 }, rate_limits: [{ status: 'allowed', rateLimitType: 'five_hour' }] };

describe('claude-runner client', () => {
  let server, dir, calls, replies;
  const run = o => runClaude({ prompt: 'THE TASK', schema: { type: 'object' }, cwd: dir, ...o });

  before(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-runner-'));
    await fs.mkdir(path.join(dir, 'notes'));
    await fs.writeFile(path.join(dir, 'notes/a.md'), '# A');
    server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const call = { headers: req.headers, body: JSON.parse(Buffer.concat(chunks)), closed: new Promise(r => res.on('close', r)) };
      calls.push(call);
      const reply = replies.shift();
      if (reply === 'hang') return;
      if (reply === 'drop') return req.socket.destroy();
      res.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json', ...reply.headers });
      res.end(JSON.stringify(reply.body));
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    process.env.CLAUDE_RUNNER_URL = `http://127.0.0.1:${server.address().port}`;
    process.env.CLAUDE_RUNNER_KEY = 'key';
  });
  after(async () => {
    delete process.env.CLAUDE_RUNNER_URL; delete process.env.CLAUDE_RUNNER_KEY;
    server.closeAllConnections?.(); server.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  beforeEach(() => { calls = []; replies = []; });

  test('sends the rules, the task and only the named files', async () => {
    replies = [{ body: OK }];
    const limits = [], notes = [];
    const out = await run({ tools: ['Read'], files: ['notes/a.md', 'notes/gone.md'], model: 'opus', onRateLimit: l => limits.push(l), onProgress: p => notes.push(p.text) });
    assert.deepEqual(out, { payload: { answer: 42 }, model: 'm', cost_usd: 0.5, tokens: 5, duration_ms: 7 });
    const { headers, body } = calls[0];
    assert.equal(headers['x-runner-key'], 'key');
    assert.equal(body.profile, 'kb-read');
    assert.equal(body.model, 'opus');
    assert.match(body.input, /# Study knowledge base[\s\S]*THE TASK$/);
    assert.deepEqual(body.files, { 'notes/a.md': Buffer.from('# A').toString('base64') });
    assert.equal(limits[0].status, 'allowed');
    assert.match(notes[0], /gone\.md is missing/);
    assert.equal(claudeReady(), true);
  });

  test('grading uses the profile without tools or files', async () => {
    replies = [{ body: { ...OK, structured: null, result: '```json\n{"a":1}\n```' } }];
    assert.deepEqual((await run({})).payload, { a: 1 });
    assert.equal(calls[0].body.profile, 'kb-grade');
    assert.ok(!('files' in calls[0].body) && !('model' in calls[0].body));
  });

  test('waits and retries when the runner is busy', async () => {
    replies = [{ status: 503, headers: { 'Retry-After': '1' }, body: { error: 'all workers busy' } }, { body: OK }];
    assert.equal((await run({})).payload.answer, 42);
    assert.equal(calls.length, 2);
  });

  test('a usage limit carries its reset time', async () => {
    const limit = { status: 'rejected', resetsAt: 1900000000, rateLimitType: 'five_hour' };
    replies = [{ status: 429, body: { error: 'limit', rate_limits: [limit] } }];
    await assert.rejects(run({}), e => e.rateLimited && e.resetsAt === 1900000000000 && e.limit.rateLimitType === 'five_hour');
  });

  test('other failures say why', async () => {
    replies = [{ status: 403, body: { detail: 'may not use profile' } }];
    await assert.rejects(run({}), /HTTP 403\): may not use profile/);
  });

  test('a dropped request is not repeated', async () => {
    replies = ['drop', { body: OK }];
    await assert.rejects(run({}), /Lost contact with claude-runner/);
    assert.equal(calls.length, 1);
  });

  test('cancelling closes the connection, and silence times out', async () => {
    replies = ['hang', 'hang'];
    const abort = new AbortController();
    const p = run({ signal: abort.signal });
    while (!calls.length) await new Promise(r => setTimeout(r, 5));
    abort.abort();
    await assert.rejects(p, e => e.cancelled);
    await calls[0].closed;
    await assert.rejects(run({ timeoutMs: 100 }), /did not answer/);
  });
});
