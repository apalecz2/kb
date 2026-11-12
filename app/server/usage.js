// Claude usage: what the CLI reports about your plan's limits, and what this app has used.
//
// Every `claude -p` call reports, for the limit window it counts against (five-hour, weekly...),
// whether you are within it ("allowed"), close to it ("allowed_warning") or over it ("rejected"),
// and when it resets. It does not report the percentage used; Claude Code's /usage shows that.
// This module keeps the latest report per window (in derived/limits.json, so it survives
// restarts), says when the Claude lane must wait, and totals this app's own usage from the job
// records in log/jobs.jsonl.
import { EventEmitter } from 'node:events';
import { PATHS } from './repo.js';

const LIMITS_FILE = `${PATHS.derived}/limits.json`;
const LABELS = { five_hour: '5-hour', seven_day: 'Weekly', seven_day_opus: 'Weekly (Opus)', seven_day_sonnet: 'Weekly (Sonnet)' };
const WINDOWS = [['Last 5 hours', 5 * 3600e3], ['Today', 'today'], ['Last 7 days', 7 * 86400e3], ['Last 30 days', 30 * 86400e3]];

export class Usage extends EventEmitter {
  constructor(repo) {
    super();
    this.repo = repo;
    this.limits = {}; // type -> { type, label, status, resets_at, overage, using_overage, utilization, updated }
    this._jobs = { size: -1, records: [] };
  }

  async load() {
    try { this.limits = (await this.repo.readJSON(LIMITS_FILE, {})).limits ?? {}; } catch { this.limits = {}; }
  }

  /** A rate_limit_info object from the CLI. */
  record(info) {
    const type = info.rateLimitType ?? 'unknown';
    const prev = this.limits[type];
    const next = {
      type, label: LABELS[type] ?? type.replace(/_/g, ' '),
      status: info.status ?? 'unknown',
      resets_at: info.resetsAt ? new Date(info.resetsAt * 1000).toISOString() : null,
      overage: info.overageStatus ?? null,
      using_overage: !!info.isUsingOverage,
      // Present on some reports (e.g. warnings); shown when the CLI provides it.
      utilization: typeof info.utilization === 'number' ? info.utilization : null,
      updated: new Date().toISOString(),
    };
    this.limits[type] = next;
    if (prev?.status === next.status && prev?.resets_at === next.resets_at) return;
    this.repo.writeJSON(LIMITS_FILE, { v: 1, limits: this.limits }).catch(() => {});
    this.emit('change', this.status());
  }

  /** A call was refused by a usage limit (the CLI may not have sent a "rejected" report). */
  rejected(err) {
    const type = err.limit?.rateLimitType ?? 'five_hour';
    this.record({ ...(err.limit ?? {}), rateLimitType: type, status: 'rejected', resetsAt: Math.round(err.resetsAt / 1000) });
  }

  /** Limits whose reset time has passed no longer apply. */
  current(now = Date.now()) {
    return Object.values(this.limits).map(l => {
      const expired = l.resets_at && Date.parse(l.resets_at) <= now;
      return expired && l.status !== 'allowed' ? { ...l, status: 'reset', stale: true } : l;
    });
  }

  /** Time (ms) until which Claude calls should wait, or null. */
  pausedUntil(now = Date.now()) {
    const until = this.current(now).filter(l => l.status === 'rejected' && l.resets_at).map(l => Date.parse(l.resets_at));
    return until.length ? Math.max(...until) : null;
  }

  nearLimit(now = Date.now()) {
    return this.current(now).some(l => l.status === 'allowed_warning' || l.status === 'rejected');
  }

  status(now = Date.now()) {
    const until = this.pausedUntil(now);
    return { limits: this.current(now), paused_until: until ? new Date(until).toISOString() : null, near_limit: this.nearLimit(now) };
  }

  /** This app's usage per time window, from finished jobs (plus running ones' cost so far). */
  async appUsage(activeJobs = [], now = new Date()) {
    const st = await this.repo.stat(PATHS.jobs);
    if (st && st.size !== this._jobs.size) this._jobs = { size: st.size, records: (await this.repo.readJSONL(PATHS.jobs)).records };
    const jobs = [...this._jobs.records, ...activeJobs.filter(j => j.cost_usd != null)];
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    return WINDOWS.map(([label, span]) => {
      const from = span === 'today' ? startOfDay : now - span;
      const inWindow = jobs.filter(j => Date.parse(j.started ?? j.created) >= from && (j.cost_usd != null || j.tokens));
      const byKind = {};
      for (const j of inWindow) {
        const k = (byKind[j.kind] ??= { jobs: 0, cost_usd: 0, tokens: 0 });
        k.jobs++; k.cost_usd += j.cost_usd ?? 0; k.tokens += j.tokens ?? 0;
      }
      const sum = f => inWindow.reduce((a, j) => a + (j[f] ?? 0), 0);
      return { label, jobs: inWindow.length, cost_usd: round(sum('cost_usd')), tokens: sum('tokens'), by_kind: byKind };
    });
  }
}

const round = x => Math.round(x * 10000) / 10000;
