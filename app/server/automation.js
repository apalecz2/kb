// Background work the server starts on its own, per config.automation:
// - review: grade pending answers when a session ends, or after idle_seconds without new answers
//   (so closing the tab mid-session still gets them graded), and at startup.
// - topup: after a session, generate questions for any topic it touched whose ready questions
//   dropped below min_ready, at most once per cooldown_hours per topic.
// - rewrite_flagged: the same generate run also rewrites that topic's flagged questions.
// - save_quota: skip automatic top-ups while Claude reports you are near or over a usage limit.
import { pendingAttempts } from './tasks/review.js';

export const AUTOMATION_DEFAULTS = {
  review: { enabled: true, idle_seconds: 120 },
  topup: { enabled: true, min_ready: 5, n: 10, cooldown_hours: 12 },
  rewrite_flagged: true,
  save_quota: true,
};

export function automationConfig(config) {
  const a = config.automation ?? {};
  return {
    review: { ...AUTOMATION_DEFAULTS.review, ...a.review },
    topup: { ...AUTOMATION_DEFAULTS.topup, ...a.topup },
    rewrite_flagged: a.rewrite_flagged ?? AUTOMATION_DEFAULTS.rewrite_flagged,
    save_quota: a.save_quota ?? AUTOMATION_DEFAULTS.save_quota,
  };
}

export class Automation {
  constructor({ store, jobs, usage = null }) {
    this.store = store;
    this.jobs = jobs;
    this.usage = usage;
    this.timer = null;
    this.firesAt = null;
    this.lastTopup = new Map(); // topic -> time (ms) of the last automatic generate
  }

  async cfg() { return automationConfig((await this.store.snapshot()).config); }

  async start() {
    const snap = await this.store.snapshot({ fresh: true });
    if (automationConfig(snap.config).review.enabled && pendingAttempts(snap).length) this.jobs.enqueue('review', {}, { reason: 'startup' });
  }

  stop() { clearTimeout(this.timer); this.timer = null; }

  /** After each saved attempt. */
  async onAttempt(attempt) {
    if (!attempt.needs_review) return;
    const { review } = await this.cfg();
    if (!review.enabled) return;
    clearTimeout(this.timer);
    this.firesAt = Date.now() + review.idle_seconds * 1000;
    this.timer = setTimeout(() => {
      this.timer = null; this.firesAt = null;
      this.jobs.enqueue('review', {}, { reason: 'idle' });
    }, review.idle_seconds * 1000);
    this.timer.unref?.();
  }

  /** When the learner finishes or ends a session. Returns the jobs it queued. */
  async onSessionEnd(sessionId) {
    const cfg = await this.cfg();
    const snap = await this.store.snapshot({ fresh: true });
    const queued = [];
    if (cfg.review.enabled && pendingAttempts(snap).length) {
      clearTimeout(this.timer); this.timer = null; this.firesAt = null;
      queued.push(this.jobs.enqueue('review', {}, { reason: 'session end' }));
    }
    const topics = new Set();
    for (const a of snap.attempts) {
      if (a.session_id !== sessionId) continue;
      for (const c of snap.qById.get(a.question_id)?.concepts ?? []) {
        const t = snap.index.byId.get(snap.index.resolve(c))?.topic;
        if (t) topics.add(t);
      }
    }
    queued.push(...this.topup([...topics], snap, cfg));
    return queued;
  }

  /** Queue generate runs for topics that are short of questions or have flagged ones. */
  topup(topics, snap, cfg) {
    const out = [];
    // Near or over a usage limit: leave the remaining quota for grading, which you are waiting on.
    if (cfg.save_quota && this.usage?.nearLimit()) return out;
    const now = Date.now();
    for (const t of topics) {
      const s = snap.supply[t];
      if (!s || s.archived) continue; // archived topics are not studied, so not topped up
      const short = cfg.topup.enabled && s.ready < cfg.topup.min_ready;
      const flagged = cfg.rewrite_flagged && s.flagged > 0;
      if (!short && !flagged) continue;
      if (this.jobs.isPending('generate', p => p.topic === t)) continue;
      const last = Math.max(this.lastTopup.get(t) ?? 0, Date.parse(this.jobs.lastFinished('generate', p => p.topic === t)?.finished ?? 0) || 0);
      if (now - last < cfg.topup.cooldown_hours * 3600_000) continue;
      this.lastTopup.set(t, now);
      out.push(this.jobs.enqueue('generate', { topic: t, n: short ? cfg.topup.n : Math.min(3, cfg.topup.n) }, { reason: short ? `only ${s.ready} ready` : `${s.flagged} flagged` }));
    }
    return out;
  }

  status() {
    return { review_at: this.firesAt ? new Date(this.firesAt).toISOString() : null };
  }
}
