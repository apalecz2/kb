#!/usr/bin/env node
// Command line entry point.
//
//   node app/cli.js serve [--port N] [--host H] [--open]   run the app (quiz, dashboard, library)
//   node app/cli.js validate                               check every file; exit 1 on errors
//   node app/cli.js review [--dry-run]                     grade pending answers now
//   node app/cli.js generate <topic> [n] [--source ID] [--dry-run]
//
// The knowledge base folder is the parent of app/ unless --root DIR or KB_ROOT says otherwise.
// review and generate run the same code as the server's background jobs; use them for scripting
// or when the server is not running.
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Repo } from './server/repo.js';
import { Store } from './server/store.js';
import { validateKB } from './core/validate.js';
import { runClaude, claudeReady } from './server/claude.js';
import { review } from './server/tasks/review.js';
import { generate } from './server/tasks/generate.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function parse(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      if (v !== undefined) out[k] = v;
      else if (argv[i + 1] && !argv[i + 1].startsWith('--') && ['port', 'host', 'root', 'source'].includes(k)) out[k] = argv[++i];
      else out[k] = true;
    } else out._.push(a);
  }
  return out;
}

const die = (msg, code = 1) => { console.error(`error: ${msg}`); process.exit(code); };

/** A job context that prints to the terminal. */
function consoleCtx(params = {}) {
  let cost = 0;
  return {
    job: { id: 'cli' }, params, signal: undefined,
    log: m => console.log(`  ${m}`), progress: m => console.log(`${m}…`),
    cost: usd => { cost += usd ?? 0; }, get total() { return cost; },
  };
}

function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  return null;
}

function loadToken(root) {
  if (process.env.KB_TOKEN) return process.env.KB_TOKEN;
  const file = path.join(root, '.kb-token');
  try { return fs.readFileSync(file, 'utf8').trim(); } catch { /* make one */ }
  const t = randomBytes(18).toString('base64url');
  fs.writeFileSync(file, t + '\n', { mode: 0o600 });
  return t;
}

async function main() {
  const args = parse(process.argv.slice(2));
  const cmd = args._[0];
  const root = path.resolve(args.root ?? process.env.KB_ROOT ?? path.join(HERE, '..'));
  if (!fs.existsSync(path.join(root, 'config.json'))) die(`${root} has no config.json. Point --root at the knowledge base folder.`);

  if (cmd === 'serve') {
    const { createApp } = await import('./server/app.js');
    const config = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
    const host = String(args.host ?? config.serve?.host ?? '127.0.0.1');
    const port = Number(args.port ?? config.serve?.port ?? 8765);
    const local = ['127.0.0.1', 'localhost', '::1'].includes(host);
    // Anything reachable from another machine needs a token; plain localhost doesn't by default.
    const token = local && !process.env.KB_TOKEN ? null : loadToken(root);
    const app = await createApp({ root, token });
    try { await app.listen(port, host); }
    catch (e) { die(e.code === 'EADDRINUSE' ? `port ${port} is in use. Is the server already running? Try --port.` : e.message); }
    const url = `http://localhost:${port}/`;
    console.log(`Study KB running at ${url}  (knowledge base: ${root})`);
    if (token) {
      const lan = lanAddress();
      console.log(`Access token required. Sign in on another device with:\n  http://${host === '0.0.0.0' && lan ? lan : host}:${port}/login?token=${token}`);
    }
    if (!claudeReady()) console.log('warning: `claude` is not on PATH, so grading, generating and ingesting will fail until it is.');
    console.log('Ctrl+C to stop.');
    if (args.open) {
      const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
      spawn(opener, [url], { stdio: 'ignore', detached: true }).unref();
    }
    const stop = async () => { console.log('\nStopping…'); await app.close(); process.exit(0); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }

  const store = new Store(new Repo(root));

  if (cmd === 'validate') {
    const files = await store.files();
    const v = validateKB(files);
    const snap = await store.snapshot();
    for (const w of v.warnings) console.log(`warning: ${w}`);
    for (const e of v.errors) console.log(`error: ${e}`);
    for (const e of snap.errors.filter(x => !v.errors.includes(x))) console.log(`error: ${e}`);
    const errors = v.errors.length + snap.errors.filter(x => !v.errors.includes(x)).length;
    console.log(`${snap.concepts.length} concepts, ${files.pool.records.length} questions, ${files.log.records.length} events, ${snap.sources.length} sources ` +
      `(${snap.stats.totals.pending} pending review). ${errors} error(s), ${v.warnings.length} warning(s).`);
    await store.derivedReady(); // leaves derived/learner/ up to date for Claude Code sessions
    process.exit(errors ? 1 : 0);
  }

  if (cmd === 'review') {
    const ctx = consoleCtx();
    const out = await review(ctx, { store, claude: runClaude }, { dryRun: !!args['dry-run'] });
    if (args['dry-run']) for (const p of out.result.prompts ?? []) console.log('\n' + '='.repeat(72) + '\n' + p);
    console.log(out.summary + (ctx.total ? ` ($${ctx.total.toFixed(2)})` : ''));
    process.exit(out.result?.pending ? 2 : 0);
  }

  if (cmd === 'generate') {
    const [, topic, n] = args._;
    if (!topic) die('usage: generate <topic> [n] [--source ID] [--dry-run]');
    const ctx = consoleCtx({ topic, ...(n ? { n: Number(n) } : {}), ...(args.source ? { source: args.source } : {}) });
    const out = await generate(ctx, { store, claude: runClaude }, { dryRun: !!args['dry-run'] });
    if (args['dry-run']) console.log('\n' + out.result.prompt);
    console.log(out.summary + (ctx.total ? ` ($${ctx.total.toFixed(2)})` : ''));
    return;
  }

  console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 12).map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
  process.exit(cmd ? 1 : 0);
}

main().catch(e => die(e.message));
