// Background jobs: grading, generating, ingesting, fetching sources. Each kind runs in a lane and
// each lane runs one job at a time: `claude` (generate, ingest, plan), `live` (grading, tutoring and planning a quiz,
// which the learner is waiting on), `attach` (reading an attachment) and `io` (downloads). Writes go through repo transactions, so
// jobs in different lanes can't race. Finished jobs are appended to
// log/jobs.jsonl so the activity page survives restarts.
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { isoLocal } from '../core/util.js';
import { PATHS } from './repo.js';

const KEEP = 200;        // finished jobs kept in memory
const LOG_LINES = 400;   // log lines kept per job

const MAX_LIMIT_RETRIES = 5; // times one job may be paused by a usage limit before it fails

export class Jobs extends EventEmitter {
  /**
   * @param {Repo} repo
   * @param {object} [o]
   * @param {(lane: string) => number|null} [o.gate]  time (ms) until which a lane must wait, or null
   * @param {(err: Error) => void} [o.onRateLimited]  a job was stopped by a usage limit
   */
  constructor(repo, { gate = () => null, onRateLimited = () => {} } = {}) {
    super();
    this.repo = repo;
    this.gate = gate;
    this.onRateLimited = onRateLimited;
    this.timers = new Map(); // lane -> timer that resumes it
    this.kinds = new Map();
    this.jobs = new Map();   // id -> job (insertion order = creation order)
    this.lanes = new Map();  // lane -> { running: job|null }
  }

  /**
   * @param {string} kind
   * @param {{ lane: string, title: (params) => string, run: (ctx) => Promise<{summary: string, result?: object}> }} def
   */
  register(kind, def) { this.kinds.set(kind, def); }

  /** Load the history of finished jobs. */
  async load() {
    const { records } = await this.repo.readJSONL(PATHS.jobs);
    for (const r of records.slice(-KEEP)) this.jobs.set(r.id, { ...r, log: r.log ?? [] });
  }

  /**
   * Queue a job. If an identical job (same kind and params) is already queued, returns that one
   * instead: a second "grade pending answers" while one is waiting would do nothing new.
   */
  enqueue(kind, params = {}, { reason = 'manual' } = {}) {
    const def = this.kinds.get(kind);
    if (!def) throw new Error(`Unknown job kind ${kind}`);
    const key = `${kind}:${JSON.stringify(params)}`;
    const dup = [...this.jobs.values()].find(j => j.status === 'queued' && j.key === key);
    if (dup) return summary(dup);
    const job = {
      v: 1, id: randomUUID(), kind, lane: def.lane, key, params, reason,
      title: def.title(params), status: 'queued', progress: null,
      created: isoLocal(), started: null, finished: null, summary: null, result: null, error: null,
      cost_usd: null, tokens: null, log: [],
    };
    this.jobs.set(job.id, job);
    this._emit(job);
    queueMicrotask(() => this._pump(job.lane));
    return summary(job);
  }

  get(id) { return this.jobs.get(id) ?? null; }

  list({ limit = 50 } = {}) {
    return [...this.jobs.values()].reverse().slice(0, limit).map(summary);
  }

  active() { return [...this.jobs.values()].filter(j => j.status === 'queued' || j.status === 'running').map(summary); }

  /** Most recent finished job of a kind matching a predicate on params. */
  lastFinished(kind, pred = () => true) {
    return [...this.jobs.values()].reverse().find(j => j.kind === kind && j.finished && pred(j.params)) ?? null;
  }

  isPending(kind, pred = () => true) {
    return [...this.jobs.values()].some(j => j.kind === kind && (j.status === 'queued' || j.status === 'running') && pred(j.params));
  }

  cancel(id) {
    const job = this.jobs.get(id);
    if (!job) return null;
    if (job.status === 'queued') { this._finish(job, 'cancelled', { summary: 'Cancelled before it started' }); }
    else if (job.status === 'running') job._abort?.abort();
    return job;
  }

  /** Queue a job and wait for its result. Rejects if it fails, is cancelled or hits a usage limit. */
  run(kind, params, opts) {
    return new Promise((resolve, reject) => {
      const { id } = this.enqueue(kind, params, opts);
      const check = j => {
        if (j.id !== id || j.status === 'running' || (j.status === 'queued' && !j.limit_waits)) return;
        this.off('job', check);
        if (j.status === 'done') return resolve(j.result);
        // Paused by a usage limit: nobody waits hours for this reply, so drop the job.
        if (j.status === 'queued') queueMicrotask(() => this.cancel(id));
        reject(new Error(j.error ?? (j.status === 'queued' ? 'Claude\'s usage limit is reached. Try again later.' : 'Cancelled')));
      };
      this.on('job', check);
    });
  }

  /** Resolves when no job is queued or running. For tests and the CLI. */
  idle() {
    if (!this.active().length) return Promise.resolve();
    return new Promise(res => {
      // Look a moment later: a finished job may queue the next one.
      const check = () => queueMicrotask(() => { if (!this.active().length) { this.off('job', check); res(); } });
      this.on('job', check);
    });
  }

  /** Re-check every lane, e.g. after a usage limit was lifted early. */
  resume() { for (const lane of new Set([...this.jobs.values()].map(j => j.lane))) this._pump(lane); }

  _pump(lane) {
    const l = this.lanes.get(lane) ?? this.lanes.set(lane, { running: null }).get(lane);
    if (l.running) return;
    const next = [...this.jobs.values()].find(j => j.lane === lane && j.status === 'queued');
    if (!next) return;
    const until = this.gate(lane);
    if (until && until > Date.now()) {
      // Wait out the limit, then try again. Queued jobs say why they are waiting.
      const msg = `Waiting for the Claude usage limit to reset (${new Date(until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })})`;
      for (const j of this.jobs.values()) if (j.lane === lane && j.status === 'queued' && j.progress !== msg) { j.progress = msg; this._emit(j); }
      clearTimeout(this.timers.get(lane));
      const t = setTimeout(() => { this.timers.delete(lane); this._pump(lane); }, Math.min(until - Date.now() + 2000, 2 ** 31 - 1));
      t.unref?.();
      this.timers.set(lane, t);
      return;
    }
    for (const j of this.jobs.values()) if (j.lane === lane && j.status === 'queued' && j.progress?.startsWith('Waiting for the Claude')) { j.progress = null; this._emit(j); }
    l.running = next;
    this._run(next).finally(() => { l.running = null; this._pump(lane); });
  }

  async _run(job) {
    const def = this.kinds.get(job.kind);
    const abort = new AbortController();
    job._abort = abort;
    job.status = 'running';
    job.started = isoLocal();
    this._emit(job);
    const ctx = {
      job, params: job.params, signal: abort.signal,
      log: msg => { job.log.push(`${isoLocal().slice(11, 19)} ${msg}`); if (job.log.length > LOG_LINES) job.log.splice(0, job.log.length - LOG_LINES); this._emit(job); },
      progress: msg => { job.progress = msg; this._emit(job); },
      cost: (usd, tokens) => {
        if (usd != null) job.cost_usd = Math.round(((job.cost_usd ?? 0) + usd) * 10000) / 10000;
        if (tokens) job.tokens = (job.tokens ?? 0) + tokens;
      },
      enqueue: (kind, params, opts) => this.enqueue(kind, params, opts),
    };
    try {
      const out = await def.run(ctx);
      this._finish(job, 'done', out ?? {});
    } catch (e) {
      if (e.rateLimited && !abort.signal.aborted && (job.limit_waits ?? 0) < MAX_LIMIT_RETRIES) {
        // Not a failure: put it back in the queue; the lane waits until the limit resets.
        job.limit_waits = (job.limit_waits ?? 0) + 1;
        Object.assign(job, { status: 'queued', started: null, progress: null });
        ctx.log(`paused: ${e.message}. It will run again when the limit resets.`);
        delete job._abort;
        this.onRateLimited(e);
        this._emit(job);
        return;
      }
      if (e.cancelled || abort.signal.aborted) this._finish(job, 'cancelled', { summary: 'Cancelled' });
      else {
        console.error(`job ${job.kind} failed:`, e);
        this._finish(job, 'failed', { error: e.message });
      }
    }
  }

  _finish(job, status, { summary = null, result = null, error = null }) {
    Object.assign(job, { status, summary, result, error, finished: isoLocal(), progress: null });
    delete job._abort;
    this._emit(job);
    const { key, _abort, ...record } = job;
    this.repo.appendJSONL(PATHS.jobs, [{ ...record, log: job.log.slice(-60) }]).catch(e => console.error(`could not record job: ${e.message}`));
    const finished = [...this.jobs.values()].filter(j => j.finished);
    for (const j of finished.slice(0, Math.max(0, finished.length - KEEP))) this.jobs.delete(j.id);
    this.emit('finished', job);
  }

  _emit(job) { this.emit('job', summary(job)); }
}

/** A job without its log, for lists and live updates. */
export function summary(job) {
  const { log, key, _abort, ...rest } = job;
  return { ...rest, log_lines: log?.length ?? 0, last_log: log?.[log.length - 1] ?? null };
}
