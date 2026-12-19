// Runs Claude through claude-runner (a separate HTTP service) instead of a local `claude`. Used by
// claude.js when CLAUDE_RUNNER_URL is set. The runner sees only what is sent with each request: the
// rules in CLAUDE.md, the prompt, and the files the task names. It never has access to this folder.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { APP_DIR } from './store.js';
import { parseReply } from '../core/util.js';

// Just over the runner's own limits (2 min in its queue, then 20 min for the run).
const DEFAULT_TIMEOUT_MS = 23 * 60 * 1000;
const CONNECT_TRIES = 5;
const NOT_CONNECTED = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'];

async function runnerKey() {
  if (process.env.CLAUDE_RUNNER_KEY) return process.env.CLAUDE_RUNNER_KEY;
  if (process.env.CLAUDE_RUNNER_KEY_FILE) return (await fs.readFile(process.env.CLAUDE_RUNNER_KEY_FILE, 'utf8')).trim();
  throw new Error('CLAUDE_RUNNER_URL is set but neither CLAUDE_RUNNER_KEY nor CLAUDE_RUNNER_KEY_FILE is');
}

/** One POST. node:http rather than fetch, which gives up when a reply takes over 5 minutes. */
function post(url, key, body, signal) {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? https : http).request(url, {
      method: 'POST', signal,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'X-Runner-Key': key },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data;
        try { data = JSON.parse(text); } catch { data = { error: text.slice(0, 500) }; }
        resolve({ status: res.statusCode, retryAfter: Number(res.headers['retry-after']) || null, data });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function readFiles(cwd, files, onProgress) {
  const out = {};
  for (const f of files) {
    try { out[f] = (await fs.readFile(path.join(cwd, f))).toString('base64'); }
    catch (e) {
      if (e.code !== 'ENOENT') throw e;
      onProgress({ kind: 'note', text: `${f} is missing, so it was not sent` });
    }
  }
  return out;
}

/** Same options, result and errors as runClaude in claude.js. Cancelling also stops the run on the runner. */
export async function runRemote({ prompt, schema, cwd, tools = [], files = [], model = null, signal, onProgress = () => {}, onRateLimit = () => {}, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const url = new URL('/v1/run', process.env.CLAUDE_RUNNER_URL);
  const timeout = AbortSignal.timeout(timeoutMs);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const key = await runnerKey();
    // The runner doesn't load a project's CLAUDE.md, so the rules the prompts refer to go with the task.
    const rules = await fs.readFile(path.join(APP_DIR, '..', 'CLAUDE.md'), 'utf8');
    const body = JSON.stringify({
      profile: tools.length ? 'kb-read' : 'kb-grade',
      prompt: 'Carry out the task on stdin. It starts with the rules in CLAUDE.md, which the task refers to.',
      input: `<claude-md>\n${rules}\n</claude-md>\n\n${prompt}`,
      json_schema: schema,
      ...(model ? { model } : {}),
      ...(tools.length ? { files: await readFiles(cwd, files, onProgress) } : {}),
    });

    for (let failures = 0; ;) {
      let res;
      try { res = await post(url, key, body, stop); }
      catch (e) {
        // Retry only if the request never arrived: after a dropped connection the run may have happened.
        if (!NOT_CONNECTED.includes(e.code) || ++failures >= CONNECT_TRIES) throw e;
        onProgress({ kind: 'note', text: 'claude-runner is not reachable; trying again' });
        await sleep(failures * 2000, null, { signal: stop });
        continue;
      }
      const { status, data } = res;
      for (const info of data.rate_limits ?? []) onRateLimit(info);
      if (status === 503) {
        onProgress({ kind: 'note', text: 'claude-runner is busy; waiting for a free slot' });
        await sleep((res.retryAfter ?? 30) * 1000, null, { signal: stop });
        continue;
      }
      if (status === 429) {
        const limit = data.rate_limits?.findLast(r => r.status === 'rejected') ?? null;
        const resetsAt = limit?.resetsAt ? limit.resetsAt * 1000 : Date.now() + (res.retryAfter ?? 300) * 1000;
        throw Object.assign(new Error(`Claude usage limit reached; resets ${new Date(resetsAt).toLocaleString()}`), { rateLimited: true, resetsAt, limit });
      }
      if (status !== 200) {
        const why = data.error ?? data.detail ?? 'no details';
        throw new Error(`claude-runner failed (HTTP ${status}): ${(typeof why === 'string' ? why : JSON.stringify(why)).slice(0, 1500)}`);
      }
      return {
        payload: parseReply(data.structured, data.result), model: data.model ?? model ?? 'claude', cost_usd: data.cost_usd ?? null,
        tokens: Object.values(data.usage ?? {}).reduce((a, b) => a + b, 0), duration_ms: data.duration_ms ?? null,
      };
    }
  } catch (e) {
    if (signal?.aborted) throw Object.assign(new Error('Cancelled'), { cancelled: true });
    if (timeout.aborted) throw new Error(`claude-runner did not answer within ${Math.round(timeoutMs / 1000)}s`);
    if (e.code && e.syscall !== 'open') throw new Error(`Lost contact with claude-runner at ${url.origin}: ${e.message || e.code}`);
    throw e;
  }
}
