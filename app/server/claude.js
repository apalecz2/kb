// Runs `claude -p` with structured JSON output. The only place that starts Claude: a local `claude`,
// or claude-runner (runner-client.js) when CLAUDE_RUNNER_URL is set.
// Set KB_CLAUDE to use another executable (the tests point it at a fake).
import { spawn, execFileSync } from 'node:child_process';
import { parseReply } from '../core/util.js';
import { runRemote } from './runner-client.js';

const DEFAULT_TIMEOUT_MS = 20 * 60 * 1000;

let resolved;
export function claudeExecutable() {
  if (resolved !== undefined) return resolved;
  const override = process.env.KB_CLAUDE;
  if (override) return (resolved = override);
  try {
    resolved = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['claude'], { encoding: 'utf8' }).split('\n')[0].trim() || null;
  } catch { resolved = null; }
  return resolved;
}

/** Whether Claude tasks can run: a claude-runner is configured, or the CLI is installed. */
export const claudeReady = () => !!process.env.CLAUDE_RUNNER_URL || !!claudeExecutable();

/**
 * @param {object} o
 * @param {string} o.prompt
 * @param {object} o.schema        JSON Schema for the reply
 * @param {string} o.cwd
 * @param {string[]} [o.tools]     tools Claude may use, e.g. ['Read', 'Glob', 'Grep']; none by default
 * @param {string[]} [o.allowed]   permission rules, e.g. ['Read(./notes/**)']
 * @param {string[]} [o.files]     files the task may read, relative to cwd; claude-runner gets only these
 * @param {string|null} [o.model]
 * @param {AbortSignal} [o.signal]
 * @param {(e: {kind: string, text: string}) => void} [o.onProgress]  tool calls as they happen
 * @param {(info: object) => void} [o.onRateLimit]  each usage-limit report from the CLI (rate_limit_info)
 * @returns {Promise<{ payload: any, model: string, cost_usd: number|null, tokens: number, duration_ms: number|null }>}
 *   Rejects with err.rateLimited = true and err.resetsAt (ms) when a usage limit stopped the call.
 */
export function runClaude(opts) {
  return process.env.CLAUDE_RUNNER_URL ? runRemote(opts) : runLocal(opts);
}

function runLocal({ prompt, schema, cwd, tools = [], allowed = [], model = null, signal, onProgress = () => {}, onRateLimit = () => {}, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const exe = claudeExecutable();
  if (!exe) return Promise.reject(new Error('The `claude` CLI is not on PATH. Install Claude Code and log in (run `claude` once), then restart the server.'));
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--json-schema', JSON.stringify(schema),
    '--no-session-persistence', '--strict-mcp-config', '--tools', tools.join(',')];
  if (allowed.length) args.push('--allowedTools', ...allowed, '--permission-mode', 'dontAsk');
  if (model) args.push('--model', model);
  const [cmd, argv] = exe.endsWith('.js') ? [process.execPath, [exe, ...args]] : [exe, args];

  return new Promise((resolve, reject) => {
    const child = spawn(cmd, argv, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
    let buf = '', stderr = '', result = null, structured = null, usedModel = null, settled = false, limit = null;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      err ? reject(err) : resolve(val);
    };
    const kill = () => { try { child.kill('SIGTERM'); } catch { /* already gone */ } };
    const onAbort = () => { kill(); finish(Object.assign(new Error('Cancelled'), { cancelled: true })); };
    const timer = setTimeout(() => { kill(); finish(new Error(`claude -p timed out after ${Math.round(timeoutMs / 1000)}s`)); }, timeoutMs);
    if (signal?.aborted) return onAbort();
    signal?.addEventListener('abort', onAbort);

    const line = l => {
      if (!l.trim()) return;
      let ev;
      try { ev = JSON.parse(l); } catch { return; }
      if (ev.type === 'system' && ev.subtype === 'init') usedModel = ev.model ?? usedModel;
      if (ev.type === 'assistant') {
        for (const c of ev.message?.content ?? []) {
          if (c.type !== 'tool_use') continue;
          if (c.name === 'StructuredOutput') { structured = c.input; continue; }
          onProgress({ kind: 'tool', text: describeTool(c.name, c.input, cwd) });
        }
      }
      if (ev.type === 'rate_limit_event' && ev.rate_limit_info) {
        limit = ev.rate_limit_info;
        try { onRateLimit(limit); } catch { /* reporting must not break the call */ }
      }
      if (ev.type === 'result') result = ev;
    };
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { line(buf.slice(0, i)); buf = buf.slice(i + 1); }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', d => { stderr += d; if (stderr.length > 20000) stderr = stderr.slice(-20000); });
    child.on('error', e => finish(new Error(`Could not start claude: ${e.message}`)));
    child.on('close', code => {
      line(buf);
      if (settled) return;
      const text = String(result?.result ?? stderr ?? buf);
      if (!result || result.is_error || result.subtype !== 'success') {
        const limited = limit?.status === 'rejected' || /usage limit|limit reached|rate limit|out of (credits|usage)/i.test(text);
        if (/not logged in|please run \/login|invalid api key|authentication_error/i.test(text)) {
          return finish(Object.assign(new Error('Claude is signed out. Run `claude` in a terminal and log in, then try again.'), { signedOut: true }));
        }
        if (limited) {
          const resetsAt = limit?.resetsAt ? limit.resetsAt * 1000 : Number(text.match(/\|(\d{10})\b/)?.[1] ?? 0) * 1000 || Date.now() + 15 * 60_000;
          return finish(Object.assign(new Error(`Claude usage limit reached; resets ${new Date(resetsAt).toLocaleString()}`), { rateLimited: true, resetsAt, limit }));
        }
      }
      if (!result) return finish(new Error(`claude -p exited ${code} without a result: ${(stderr || buf).trim().slice(0, 1500)}`));
      if (result.is_error || result.subtype !== 'success') {
        return finish(new Error(`claude -p failed (${result.subtype}): ${text.slice(0, 1500)}`));
      }
      let payload;
      try { payload = parseReply(result.structured_output ?? structured, result.result); }
      catch (e) { return finish(e); }
      const fromUsage = Object.keys(result.modelUsage ?? {})[0];
      const u = result.usage ?? {};
      const tokens = (u.input_tokens ?? 0) + (u.output_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
      finish(null, { payload, model: fromUsage ?? usedModel ?? model ?? 'claude', cost_usd: result.total_cost_usd ?? null, tokens, duration_ms: result.duration_ms ?? null });
    });
    child.stdin.on('error', () => { /* child exited early; reported on close */ });
    child.stdin.end(prompt);
  });
}

function describeTool(name, input = {}, cwd) {
  const rel = p => (typeof p === 'string' && cwd && p.startsWith(cwd) ? p.slice(cwd.length + 1) : p);
  if (name === 'Read') {
    const range = input.offset ? ` (from line ${input.offset})` : input.pages ? ` (pages ${input.pages})` : '';
    return `Reading ${rel(input.file_path)}${range}`;
  }
  if (name === 'Grep') return `Searching for "${input.pattern}"${input.path ? ` in ${rel(input.path)}` : ''}`;
  if (name === 'Glob') return `Listing ${input.pattern}`;
  return `${name}`;
}
