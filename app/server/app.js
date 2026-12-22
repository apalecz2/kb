// Wires the server together: folder access, snapshot, jobs, automation, HTTP and live events.
import { Repo, PATHS } from './repo.js';
import { Store } from './store.js';
import { Jobs } from './jobs.js';
import { Automation } from './automation.js';
import { Router, EventHub, createHttpServer } from './http.js';
import { runClaude } from './claude.js';
import { review } from './tasks/review.js';
import { tutor } from './tasks/tutor.js';
import { compose } from './tasks/compose.js';
import { generate } from './tasks/generate.js';
import { ingest, plan } from './tasks/ingest.js';
import { attach } from './tasks/attach.js';
import { acquire } from './sources/acquire.js';
import { registerApi } from './api.js';
import { Usage } from './usage.js';

/**
 * @param {object} o
 * @param {string} o.root     the kb/ folder
 * @param {string|null} [o.token]  require this token (cookie or Bearer) on every request
 * @param {Function} [o.claude]    replaces runClaude (tests)
 */
export async function createApp({ root, token = null, claude = runClaude }) {
  const hub = new EventHub();
  let pendingPaths = new Set(), flush = null;
  const repo = new Repo(root, {
    // Tell open pages what changed, batched; derived/ and job records are not interesting to them.
    onWrite: paths => {
      for (const p of paths) if (!p.startsWith(`${PATHS.derived}/`) && p !== PATHS.jobs) pendingPaths.add(p);
      if (!pendingPaths.size || flush) return;
      flush = setTimeout(() => { hub.broadcast('kb', { paths: [...pendingPaths] }); pendingPaths = new Set(); flush = null; }, 150);
    },
  });
  for (const d of [PATHS.notes, 'questions', 'log', PATHS.sourceDir, PATHS.drafts, PATHS.derived]) await repo.mkdir(d);
  const store = new Store(repo);
  await store.snapshot(); // fail fast on an unreadable config or concepts file

  // Usage limits: Claude jobs wait while a limit is in force and resume when it resets.
  const usage = new Usage(repo);
  await usage.load();
  const jobs = new Jobs(repo, { gate: lane => (lane !== 'io' ? usage.pausedUntil() : null), onRateLimited: e => usage.rejected(e) });
  await jobs.load();
  const withLimits = opts => claude({ ...opts, onRateLimit: info => usage.record(info) });
  const env = { store, claude: withLimits, jobs };
  const titleOf = {
    review: p => (p.disputes ? 'Re-grade a disputed answer' : p.since ? `Re-grade written answers since ${p.since.slice(0, 10)}` : 'Grade pending answers'),
    generate: p => `Generate ${p.n ?? ''} questions for ${p.topic ?? p.title ?? 'a quiz'}${p.source ? ` from ${p.source}` : ''}`.replace('  ', ' '),
    ingest: p => `${p.revise ? 'Revise draft' : 'Ingest'} ${(p.source_ids ?? [p.source_id]).join(' + ')}${p.part ? ` (${p.part})` : ''}`,
    plan: p => `Plan parts for ${p.source_id}`,
    acquire: p => `Add ${p.kind} source${p.title ? ` "${p.title}"` : ''}`,
  };
  // The learner is waiting on these, so they have their own lane: a long generate or ingest can't hold them up.
  jobs.register('review', { lane: 'live', title: titleOf.review, run: ctx => review(ctx, env) });
  jobs.register('tutor', { lane: 'live', title: () => 'Tutor a missed answer', run: ctx => tutor(ctx, env) });
  jobs.register('compose', { lane: 'live', title: () => 'Plan a quiz', run: ctx => compose(ctx, env) });
  jobs.register('generate', { lane: 'claude', title: titleOf.generate, run: ctx => generate(ctx, env) });
  jobs.register('ingest', { lane: 'claude', title: titleOf.ingest, run: ctx => ingest(ctx, env) });
  // An attachment is read in its own lane: neither a long ingest nor grading waits for the other.
  jobs.register('attach', { lane: 'io', title: () => 'Fetch an attachment', run: ctx => attach(ctx, env) });
  jobs.register('study', { lane: 'attach', title: p => `Read ${p.source_ids.join(' + ')}`, run: ctx => ingest(ctx, env) });
  jobs.register('plan', { lane: 'claude', title: titleOf.plan, run: ctx => plan(ctx, env) });
  jobs.register('acquire', { lane: 'io', title: titleOf.acquire, run: ctx => acquire(ctx, env) });
  jobs.on('job', j => hub.broadcast('job', j));

  const automation = new Automation({ store, jobs, usage });
  usage.on('change', st => { hub.broadcast('usage', st); if (!st.paused_until) jobs.resume(); });
  // A finished ingest that produced a draft, or a source that was added, may want follow-up work.
  jobs.on('finished', j => {
    if (j.status !== 'done') return;
    if (j.kind === 'attach') jobs.enqueue('study', { source_ids: j.result.source_ids, attach: j.params.attach }, { reason: 'attached' });
    // The first concepts are ready to study; read the rest behind them. One more run, not a loop:
    // a long book is better planned into parts in the Library.
    if (j.kind === 'study' && j.result?.approved && j.result.remaining && !j.params.attach.once) jobs.enqueue('ingest', { source_ids: j.params.source_ids, focus: j.result.remaining, attach: { ...j.params.attach, rest: true } }, { reason: 'rest of an attachment' });
    if (j.kind === 'acquire' && j.params.auto_plan && j.result?.source_id) jobs.enqueue('plan', { source_id: j.result.source_id }, { reason: 'after adding source' });
    if (j.kind === 'acquire' && j.params.auto_ingest && j.result?.source_id) jobs.enqueue('ingest', { source_ids: [j.result.source_id], ...(j.params.topic ? { topic: j.params.topic } : {}) }, { reason: 'after adding source' });
  });

  const router = new Router();
  registerApi(router, { store, jobs, automation, hub, usage });
  const server = createHttpServer(router, { token });

  return {
    store, jobs, automation, hub, server, usage,
    async listen(port, host = '127.0.0.1') {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
      await automation.start();
      return server.address();
    },
    async close() {
      automation.stop();
      hub.close();
      for (const j of jobs.active()) jobs.cancel(j.id);
      const closed = new Promise(r => server.close(r));
      server.closeAllConnections?.(); // keep-alive connections would hold close() open
      await closed;
      await store.derivedReady();
    },
  };
}
