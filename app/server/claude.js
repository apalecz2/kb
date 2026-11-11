// Runs `claude -p` with structured JSON output. The only place that starts Claude.
// Set KB_CLAUDE to use another executable (the tests point it at a fake).
import { spawn, execFileSync } from 'node:child_process';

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

/**
 * @param {object} o
 * @param {string} o.prompt
 * @param {object} o.schema        JSON Schema for the reply
 * @param {string} o.cwd
 * @param {string[]} [o.tools]     tools Claude may use, e.g. ['Read', 'Glob', 'Grep']; none by default
 * @param {string[]} [o.allowed]   permission rules, e.g. ['Read(./notes/**)']
 * @param {string|null} [o.model]
 * @param {AbortSignal} [o.signal]
 * @param {(e: {kind: string, text: string}) => void} [o.onProgress]  tool calls as they happen
 * @returns {Promise<{ payload: any, model: string, cost_usd: number|null, duration_ms: number|null }>}
 */
export function runClaude({ prompt, schema, cwd, tools = [], allowed = [], model = null, signal, onProgress = () => {}, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const exe = claudeExecutable();
  if (!exe) return Promise.reject(new Error('The `claude` CLI is not on PATH. Install Claude Code and log in (run `claude` once), then restart the server.'));
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--json-schema', JSON.stringify(schema),
    '--no-session-persistence', '--strict-mcp-config', '--tools', tools.join(',')];
  if (allowed.length) args.push('--allowedTools', ...allowed, '--permission-mode', 'dontAsk');
  if (model) args.push('--model', model);
  const [cmd, argv] = exe.endsWith('.js') ? [process.execPath, [exe, ...args]] : [exe, args];

  return new Promise((resolve, reject) => {
    const child = spawn(cmd, argv, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
    let buf = '', stderr = '', result = null, structured = null, usedModel = null, settled = false;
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
      if (!result) return finish(new Error(`claude -p exited ${code} without a result: ${(stderr || buf).trim().slice(0, 1500)}`));
      if (result.is_error || result.subtype !== 'success') {
        return finish(new Error(`claude -p failed (${result.subtype}): ${String(result.result ?? stderr).slice(0, 1500)}`));
      }
      let payload = result.structured_output ?? structured;
      if (payload == null) {
        const text = String(result.result ?? '').trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
        try { payload = JSON.parse(text); }
        catch { return finish(new Error(`Could not parse Claude's reply as JSON: ${text.slice(0, 500)}`)); }
      }
      const fromUsage = Object.keys(result.modelUsage ?? {})[0];
      finish(null, { payload, model: fromUsage ?? usedModel ?? model ?? 'claude', cost_usd: result.total_cost_usd ?? null, duration_ms: result.duration_ms ?? null });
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
