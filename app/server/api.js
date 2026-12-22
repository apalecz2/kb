// The JSON API used by the pages. Handlers validate input, call the logic modules and tasks, and
// return plain objects. Long-running work (anything that calls Claude or the network) is queued
// as a job and reported over /api/events.
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { HttpError, readJSON } from './http.js';
import { PATHS } from './repo.js';
import { buildSession, activeQuestions, openFixes, MAX_FIXES, TYPES, STYLES, parseScope, parseMix, activeConceptsInScope, formatScope } from '../core/select.js';
import { applyDraft, undoAttachment, attachmentKind } from './tasks/attach.js';
import { learnerFiles, learnerPath } from '../core/learner.js';
import { PRIORITIES } from '../core/focus.js';
import { isoLocal } from '../core/util.js';
import { attemptFields, resolveGrade, rubricOf, MISS } from '../core/grade.js';
import { validateKB } from '../core/validate.js';
import { pendingAttempts } from './tasks/review.js';
import { fixView, TUTOR_ASKS, MAX_TURNS } from './tasks/tutor.js';
import { automationConfig, AUTOMATION_DEFAULTS } from './automation.js';
import { setDraftStatus, listDrafts, publicDraft, draftPath, draftSourceIds } from './drafts.js';
import { KINDS } from './sources/acquire.js';
import { topicErrors } from '../core/topics.js';
import { claudeReady } from './claude.js';

const UPLOAD_LIMIT = 300 * 1024 * 1024;
const FLAG_REASONS = ['wrong', 'ambiguous', 'badly-written', 'other'];

const bad = msg => new HttpError(400, msg);
const notFound = msg => new HttpError(404, msg);
const int = (v, lo, hi, dflt) => { const n = Number(v); return Number.isInteger(n) && n >= lo && n <= hi ? n : dflt; };

let toolCache = null;
function tools() {
  if (toolCache) return toolCache;
  const has = cmd => { try { execFileSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { stdio: 'ignore' }); return true; } catch { return false; } };
  return (toolCache = { claude: claudeReady(), pdftotext: has('pdftotext'), 'yt-dlp': has('yt-dlp'), git: has('git'), man: has('man') });
}

function reviewView(snap, r) {
  const q = snap.qById.get(r.question_id);
  const a = snap.events.find(e => e.type === 'attempt' && e.id === r.attempt_id);
  // Follow-up questions written for this question's missed points (long answers).
  const follow_ups = q ? snap.questions.filter(d => d.drill_of?.question_id === q.id)
    .map(d => ({ id: d.id, point: d.drill_of.point, prompt: d.type === 'cloze' ? d.text : d.prompt })) : [];
  return { ...r, question: q ?? null, response: a?.response ?? null, rubric: q ? rubricOf(q) : [], follow_ups };
}

export function registerApi(router, { store, jobs, automation, hub, usage }) {
  const snap = () => store.snapshot();
  const r = (m, p, h) => router.add(m, p, h);

  // ------------------------------------------------------------- overview

  r('GET', '/api/kb', async () => {
    const s = await snap();
    const drafts = await listDrafts(store);
    return {
      config: s.config, automation: { ...automationConfig(s.config), ...automation.status() },
      concepts: s.concepts, topics: [...new Set(s.concepts.map(c => c.topic))].sort(), focus: s.focus,
      sources: s.sources.map(({ plan, ingests, ...x }) => ({ ...x, parts: plan?.parts?.length ?? 0, ingested: ingests?.length ?? 0 })),
      stats: s.stats, concept_state: s.state.concepts, supply: s.supply,
      errors: s.errors, warnings: s.warnings.length,
      drafts_pending: drafts.filter(d => d.status === 'pending').length,
      jobs: jobs.active(), tools: tools(), generated: s.generated, usage: usage.status(),
    };
  });

  r('GET', '/api/questions', async (req, res, p, url) => {
    const s = await snap();
    const ids = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean).slice(0, 500);
    return { questions: ids.map(id => s.qById.get(id)).filter(Boolean), meta: Object.fromEntries(ids.map(id => [id, s.state.questions[id] ?? null])) };
  });

  r('GET', '/api/validate', async () => {
    const files = await store.files();
    const v = validateKB(files);
    const s = await snap();
    return { errors: [...v.errors, ...s.errors.filter(e => !v.errors.includes(e))], warnings: v.warnings };
  });

  r('GET', '/api/events', (req, res) => { hub.attach(req, res); });

  r('GET', '/api/usage', async () => ({ ...usage.status(), app: await usage.appUsage(jobs.active()) }));

  // ------------------------------------------------------------- quiz

  /** Scope, size, mix and filters of a quiz request, checked. */
  function quizRequest(s, b) {
    const f = b.filters ?? {};
    const list = (v, ok, what) => {
      if (v == null) return undefined;
      if (!Array.isArray(v) || !v.every(ok)) throw bad(`Unknown ${what}`);
      return v;
    };
    const filters = {
      concepts: list(f.concepts, id => s.index.resolve(id), 'concept'), sources: list(f.sources, id => s.sources.some(x => x.id === id), 'source'),
      types: list(f.types, t => TYPES.includes(t), 'question type'),
      style: STYLES.includes(f.style) ? f.style : undefined, difficulty: int(f.difficulty, 1, 3, undefined),
    };
    return { scope: parseScope(b.scope), size: int(b.size, 1, 200, s.config.session_size), mix: parseMix(b.mix), filters };
  }
  const plan = (s, q) => buildSession({ ...q, concepts: s.concepts, questions: s.questions, state: s.state, config: s.config, focus: s.focus });

  r('POST', '/api/session/preview', async req => {
    const s = await snap(), q = quizRequest(s, await readJSON(req)), p = plan(s, q);
    const ids = activeConceptsInScope(q.scope, s.concepts, s.questions, s.focus, s.state, new Date(), q.filters);
    // Sources the quiz could draw on, before narrowing to some of them.
    const inQuiz = new Set(ids), sources = {};
    for (const x of activeQuestions(s.questions, s.state)) {
      if (x.concepts.some(c => inQuiz.has(s.index.resolve(c)))) for (const id of x.sources ?? []) sources[id] = (sources[id] ?? 0) + 1;
    }
    for (const id of ids) for (const src of s.index.byId.get(id).sources ?? []) sources[src] ??= 0;
    return {
      scope: formatScope(q.scope), size: q.size, mix: q.mix, concepts: ids, sources, plan: p.plan,
      // What the session would ask, in order: lets the start screen show why.
      items: p.items.map(({ question_id, concept_id, reason, topic, detail, warmup }) => ({ question_id, concept_id, reason, topic, detail, warmup })),
      ready: p.items.length, fixes: Math.min(p.fixes.length, MAX_FIXES),
    };
  });

  r('POST', '/api/sessions', async req => {
    const s = await snap(), b = await readJSON(req), q = quizRequest(s, b), p = plan(s, q);
    const items = b.only_fixes ? [] : p.items;
    return {
      id: randomUUID(), scope: formatScope(q.scope), size: q.size, mix: q.mix, plan: p.plan,
      items: items.map(it => ({ ...it, question: s.qById.get(it.question_id) })),
      fixes: p.fixes.slice(0, MAX_FIXES).map(f => fixView(s, f)),
    };
  });

  // A typed request -> a quiz to look over before it starts.
  r('POST', '/api/compose', async req => {
    const request = String((await readJSON(req)).request ?? '').trim().slice(0, 2000);
    if (!request) throw bad('Say what you want to study');
    if (usage.pausedUntil()) throw new HttpError(429, 'Claude\'s usage limit is reached. The shortcuts below still work.');
    try { return { quiz: await jobs.run('compose', { request }) }; }
    catch (e) { throw new HttpError(502, e.message); }
  });

  r('POST', '/api/sessions/:id/end', async (req, res, { id }) => ({ jobs: await automation.onSessionEnd(id) }));

  r('GET', '/api/sessions/:id', async (req, res, { id }) => {
    const s = await snap();
    const reviews = new Map(s.stats.recent_reviews.map(x => [x.attempt_id, x]));
    const attempts = s.attempts.filter(a => a.session_id === id).map(a => {
      const raw = s.events.find(e => e.id === a.id);
      const rv = reviews.get(a.id);
      return { id: a.id, question_id: a.question_id, ts: a.ts, status: a.status, score: a.score, source: a.source, per_concept: a.perConcept,
        response: raw?.response ?? null, review: rv ? reviewView(s, rv) : null };
    });
    const mine = new Set(attempts.map(a => a.id));
    const fixes = openFixes(Object.keys(s.state.concepts), s.state).filter(f => mine.has(f.attempt_id)).map(f => fixView(s, f));
    return { id, attempts, fixes, streak: s.stats.streak, grading: jobs.isPending('review') };
  });

  r('POST', '/api/attempts', async req => {
    const b = await readJSON(req);
    const s = await snap();
    const q = s.qById.get(b.question_id);
    if (!q) throw notFound(`Unknown question ${b.question_id}`);
    if (typeof b.session_id !== 'string' || !b.session_id) throw bad('session_id is required');
    const confidence = int(b.confidence, 1, 3, null);
    if (!confidence) throw bad('confidence must be 1, 2 or 3');
    let fields;
    try { fields = attemptFields(q, b); } catch (e) { throw bad(e.message); }
    const [event] = await store.appendEvents([{
      type: 'attempt', question_id: q.id, session_id: b.session_id, confidence,
      duration_ms: int(b.duration_ms, 0, 864e5, 0), ...fields,
    }]);
    automation.onAttempt(event).catch(e => console.error(e));
    // A miss comes back with what the fix card needs, so it appears at once.
    const after = await snap();
    const fix = openFixes(q.concepts.map(c => after.index.resolve(c)).filter(Boolean), after.state).find(f => f.attempt_id === event.id);
    return { attempt: event, grade: resolveGrade(event, q, null), fix: fix ? fixView(after, fix) : null };
  });

  // The learner worked through a miss (`fixed`, with what they wrote) or put it off (`skipped`).
  r('POST', '/api/lessons', async req => {
    const b = await readJSON(req);
    const s = await snap();
    const a = s.attempts.find(x => x.id === b.attempt_id);
    if (!a) throw notFound(`No attempt ${b.attempt_id}`);
    if (!['fixed', 'skipped'].includes(b.outcome)) throw bad('outcome must be fixed or skipped');
    const response = String(b.response ?? '').trim().slice(0, 4000);
    if (b.outcome === 'fixed' && !response) throw bad('Say the idea back in your own words first');
    const missed = Object.entries(a.perConcept).filter(([, score]) => score < MISS).map(([id]) => id);
    const events = await store.appendEvents(missed.map(concept_id => ({ type: 'lesson', concept_id, attempt_id: a.id, outcome: b.outcome, ...(response ? { response } : {}) })));
    return { events, streak: (await snap()).stats.streak };
  });

  r('POST', '/api/tutor', async req => {
    const b = await readJSON(req);
    const s = await snap();
    if (!s.attempts.some(a => a.id === b.attempt_id)) throw notFound(`No attempt ${b.attempt_id}`);
    if (!Object.hasOwn(TUTOR_ASKS, b.ask ?? '')) throw bad(`ask must be one of ${Object.keys(TUTOR_ASKS).join(', ')}`);
    if (!Array.isArray(b.turns) || b.turns.some(t => !['learner', 'tutor'].includes(t?.role) || typeof t.text !== 'string')) throw bad('turns must be [{ role, text }]');
    if (b.turns.filter(t => t.role === 'learner').length > MAX_TURNS) throw bad('That is enough for one sitting. Say it back in your own words, or leave it for later.');
    if (usage.pausedUntil()) throw new HttpError(429, 'Claude\'s usage limit is reached. The lesson and the answer still work.');
    const turns = b.turns.map(t => ({ role: t.role, text: t.text.slice(0, 2000) }));
    try { return await jobs.run('tutor', { attempt_id: b.attempt_id, ask: b.ask, turns }, { reason: 'manual' }); }
    catch (e) { throw new HttpError(502, e.message); }
  });

  r('POST', '/api/flags', async req => {
    const b = await readJSON(req);
    const s = await snap();
    if (!s.qById.get(b.question_id)) throw notFound(`Unknown question ${b.question_id}`);
    if (!FLAG_REASONS.includes(b.reason)) throw bad(`reason must be one of ${FLAG_REASONS.join(', ')}`);
    const note = typeof b.note === 'string' && b.note.trim() ? b.note.trim().slice(0, 1000) : null;
    const [event] = await store.appendEvents([{ type: 'flag', question_id: b.question_id, reason: b.reason, ...(note ? { note } : {}) }]);
    return { event };
  });

  r('GET', '/api/reviews', async (req, res, p, url) => {
    const s = await snap();
    const since = url.searchParams.get('since');
    const limit = int(url.searchParams.get('limit'), 1, 200, 30);
    const list = s.stats.recent_reviews.filter(x => !since || x.ts > since).slice(0, limit);
    return { reviews: list.map(x => reviewView(s, x)), newest: s.stats.recent_reviews[0]?.ts ?? null };
  });

  // Dispute one grade: Claude re-grades that answer once more, with the learner's note.
  r('POST', '/api/reviews/:attempt/dispute', async (req, res, { attempt }) => {
    const b = await readJSON(req);
    const s = await snap();
    const a = s.events.find(e => e.type === 'attempt' && e.id === attempt);
    if (!a) throw notFound(`No attempt ${attempt}`);
    if (!a.needs_review) throw bad('Only written answers are graded by Claude');
    const note = String(b.note ?? '').trim().slice(0, 1000);
    return { job: jobs.enqueue('review', { attempt_ids: [attempt], disputes: { [attempt]: note } }, { reason: 'dispute' }) };
  });

  // Re-grade every written answer from the last N days under the current grading rules.
  r('POST', '/api/regrade', async req => {
    const b = await readJSON(req);
    const days = int(b.days, 1, 365, 7);
    const since = isoLocal(new Date(Date.now() - days * 86400e3));
    return { job: jobs.enqueue('review', { since }, { reason: `re-grade last ${days} days` }) };
  });

  r('POST', '/api/review', async () => {
    const s = await store.snapshot({ fresh: true });
    if (!pendingAttempts(s).length) return { job: null, message: 'Nothing is waiting for review' };
    return { job: jobs.enqueue('review', {}, { reason: 'manual' }) };
  });

  // ------------------------------------------------------------- notes

  r('GET', '/api/notes', async (req, res, p, url) => {
    const note = url.searchParams.get('path') ?? '';
    if (!/^notes\/[\w./-]+\.md$/.test(note) || note.includes('..')) throw bad(`Not a note path: ${note}`);
    const s = await snap();
    const text = s.noteText.get(note);
    if (text == null) throw notFound(`No note ${note}`);
    return { path: note, text };
  });

  // What Claude is told about the learner for one topic: the same text it reads.
  r('GET', '/api/learner', async (req, res, p, url) => {
    const topic = url.searchParams.get('topic') ?? '';
    const text = learnerFiles(await snap()).get(learnerPath(topic));
    if (!text) throw notFound(`No topic ${topic}`);
    return { topic, text };
  });

  r('GET', '/api/notes/index', async () => {
    const s = await snap();
    return {
      notes: [...s.notes].map(([p, n]) => ({ path: p, topic: n.meta.topic ?? null, title: n.headings.find(h => h.level === 1)?.text ?? p, concepts: n.meta.concepts ?? [], sources: n.meta.sources ?? [] })),
    };
  });

  // ------------------------------------------------------------- sources, drafts

  r('GET', '/api/sources', async () => {
    const s = await snap();
    const conceptsBy = {};
    for (const c of s.concepts) for (const id of c.sources ?? []) conceptsBy[id] = (conceptsBy[id] ?? 0) + 1;
    return { sources: s.sources.map(x => ({ ...x, concept_count: conceptsBy[x.id] ?? 0 })), drafts: await listDrafts(store), kinds: KINDS, tools: tools() };
  });

  r('GET', '/api/sources/:id', async (req, res, { id }) => {
    const s = await snap();
    const source = s.sources.find(x => x.id === id);
    if (!source) throw notFound(`No source ${id}`);
    const concepts = s.concepts.filter(c => c.sources?.includes(id));
    const questions = s.questions.filter(q => q.sources?.includes(id));
    return { source, concepts, question_count: questions.length, drafts: (await listDrafts(store)).filter(d => d.source_ids.includes(id)) };
  });

  r('GET', '/api/sources/:id/text', async (req, res, { id }, url) => {
    const s = await snap();
    const source = s.sources.find(x => x.id === id);
    if (!source) throw notFound(`No source ${id}`);
    const file = url.searchParams.get('file') ?? source.text;
    if (![source.text, ...source.files].includes(file)) throw bad('Not a file of this source');
    if (/\.(pdf|json|html?)$/.test(file)) return { file, text: null, binary: true };
    const text = await store.repo.readText(file);
    const limit = 200_000;
    return { file, text: text.slice(0, limit), truncated: text.length > limit, length: text.length };
  });

  r('GET', '/api/sources/:id/file', async (req, res, { id }, url) => {
    const s = await snap();
    const source = s.sources.find(x => x.id === id);
    const file = url.searchParams.get('file');
    if (!source || !source.files.includes(file)) throw notFound('No such file');
    const type = { '.pdf': 'application/pdf', '.html': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.json': 'application/json' }[path.extname(file)] ?? 'text/plain; charset=utf-8';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': 'sandbox' });
    await pipeline(store.repo.stream(file), res);
  });

  r('POST', '/api/uploads', async req => {
    const name = path.basename(decodeURIComponent(String(req.headers['x-filename'] ?? 'upload'))).slice(0, 200);
    const size = Number(req.headers['content-length'] ?? 0);
    if (size > UPLOAD_LIMIT) throw new HttpError(413, `Files up to ${UPLOAD_LIMIT / 1e6} MB`);
    const id = randomUUID();
    const rel = `${PATHS.uploads}/${id}`;
    await store.repo.mkdir(PATHS.uploads);
    let seen = 0;
    req.on('data', c => { seen += c.length; if (seen > UPLOAD_LIMIT) req.destroy(new Error('too large')); });
    try { await pipeline(req, createWriteStream(store.repo.abs(rel))); }
    catch (e) { await store.repo.remove(rel).catch(() => {}); throw e; } // no partial files left behind
    return { upload: { id, name, size: seen } };
  });

  r('POST', '/api/sources', async req => {
    const b = await readJSON(req);
    const kind = b.upload ? 'file' : b.kind;
    if (kind !== 'file' && !KINDS.includes(kind)) throw bad(`kind must be one of ${KINDS.join(', ')}`);
    const allowed = ['title', 'trust', 'topic', 'description', 'text', 'url', 'page', 'section', 'repo', 'path', 'ref', 'upload', 'auto_plan', 'auto_ingest'];
    const params = { kind, ...Object.fromEntries(allowed.filter(k => b[k] != null && b[k] !== '').map(k => [k, b[k]])) };
    if (params.topic && topicErrors(params.topic).length) throw bad(topicErrors(params.topic)[0]);
    return { job: jobs.enqueue('acquire', params, { reason: 'manual' }) };
  });

  r('DELETE', '/api/sources/:id', async (req, res, { id }) => {
    const s = await snap();
    const source = s.sources.find(x => x.id === id);
    if (!source) throw notFound(`No source ${id}`);
    const used = s.concepts.some(c => c.sources?.includes(id)) || s.questions.some(q => q.sources?.includes(id)) || [...s.notes.values()].some(n => n.citations.includes(id));
    if (used || source.ingests?.length) throw new HttpError(409, 'This source has been ingested and notes or concepts refer to it, so it cannot be removed.');
    await store.updateSources(doc => ({ ...doc, sources: doc.sources.filter(x => x.id !== id) }));
    await store.repo.remove(`${PATHS.sourceDir}/${id}`);
    return { removed: id };
  });

  r('POST', '/api/sources/:id/plan', async (req, res, { id }) => {
    const b = await readJSON(req);
    if (!(await snap()).sources.some(x => x.id === id)) throw notFound(`No source ${id}`);
    return { job: jobs.enqueue('plan', { source_id: id, ...(b.goal ? { goal: String(b.goal).slice(0, 2000) } : {}) }) };
  });

  /** Validate an ingest request and queue it. The first source is primary (its plan, its part). */
  async function queueIngest(ids, b) {
    const s = await snap();
    ids = [...new Set(ids.map(String))];
    if (!ids.length) throw bad('Choose at least one source');
    if (ids.length > 12) throw bad('At most 12 sources in one ingest');
    const sources = ids.map(id => s.sources.find(x => x.id === id));
    const missing = ids.find((id, i) => !sources[i]);
    if (missing) throw notFound(`No source ${missing}`);
    const primary = sources[0];
    // An empty topic means Claude chooses (CLAUDE.md, "Choosing topics").
    const topic = String(b.topic ?? '').trim();
    if (topic && !s.concepts.some(c => c.topic === topic) && topicErrors(topic).length) throw bad(topicErrors(topic)[0]);
    if (b.part && !primary.plan?.parts?.some(x => x.id === b.part)) throw bad(`No part ${b.part}`);
    const params = { source_ids: ids, ...(topic ? { topic } : {}), ...(b.part ? { part: b.part } : {}), ...(b.focus?.trim() ? { focus: b.focus.trim().slice(0, 4000) } : {}) };
    return { job: jobs.enqueue('ingest', params) };
  }

  r('POST', '/api/sources/:id/ingest', async (req, res, { id }) => {
    const b = await readJSON(req);
    return queueIngest([id, ...(Array.isArray(b.with) ? b.with : [])], b);
  });

  r('POST', '/api/ingest', async req => {
    const b = await readJSON(req);
    if (!Array.isArray(b.source_ids)) throw bad('Send source_ids: [...]');
    return queueIngest(b.source_ids, b);
  });

  r('GET', '/api/drafts', async () => ({ drafts: await listDrafts(store) }));

  r('GET', '/api/drafts/:id', async (req, res, { id }) => {
    if (!/^[\w-]+$/.test(id)) throw bad('Bad draft id');
    try { return { draft: publicDraft(await store.repo.readJSON(draftPath(id))) }; }
    catch (e) { if (e.code === 'ENOENT') throw notFound(`No draft ${id}`); throw e; }
  });

  r('POST', '/api/drafts/:id/approve', async (req, res, { id }) => {
    const b = await readJSON(req);
    if (!/^[\w-]+$/.test(id)) throw bad('Bad draft id');
    let out;
    try { out = await applyDraft(store, id, { exclude: Array.isArray(b.exclude) ? b.exclude.map(String) : [] }); }
    catch (e) { if (e.details) throw new HttpError(409, e.message, e.details); throw e; }
    const n = int(b.generate, 0, 100, 0);
    const queued = n ? out.topics.map(t => jobs.enqueue('generate', { topic: t, n }, { reason: 'after ingest' })) : [];
    return { draft: publicDraft(out.draft), new_concepts: out.newConcepts, concepts: out.concepts, jobs: queued };
  });

  // Attach files, links or pasted text and study them: fetched, read and added without more questions.
  r('POST', '/api/attach', async req => {
    const b = await readJSON(req);
    if (!Array.isArray(b.items) || !b.items.length) throw bad('Attach a file or a link');
    if (b.items.length > 5) throw bad('At most 5 attachments at once');
    const items = b.items.map(x => {
      if (x?.upload?.id) return { kind: 'file', upload: { id: String(x.upload.id), name: String(x.upload.name ?? '') } };
      if (typeof x?.url === 'string' && /^https?:\/\/\S+$/.test(x.url)) return { kind: attachmentKind(x.url), url: x.url };
      if (typeof x?.text === 'string' && x.text.trim()) return { kind: 'text', text: x.text };
      throw bad('Each attachment is a file, a web address or some text');
    });
    const request = String(b.request ?? '').trim().slice(0, 2000);
    const attach = { id: randomUUID(), ...(request ? { request } : {}), ...(b.once ? { once: true } : {}) };
    return { id: attach.id, job: jobs.enqueue('attach', { items, attach }) };
  });

  r('POST', '/api/attach/:id/undo', async (req, res, { id }) => {
    for (const j of jobs.active()) if (j.params.attach?.id === id) jobs.cancel(j.id);
    const out = await undoAttachment(store, id);
    if (!out) throw notFound('Nothing to undo');
    return out;
  });

  r('POST', '/api/drafts/:id/revise', async (req, res, { id }) => {
    const b = await readJSON(req);
    const d = await store.repo.readJSON(draftPath(id)).catch(() => { throw notFound(`No draft ${id}`); });
    if (d.status !== 'pending') throw bad(`Draft is ${d.status}`);
    const params = { source_ids: draftSourceIds(d), ...(d.topic_mode === 'auto' ? {} : { topic: d.topic }), ...(d.part ? { part: d.part } : {}), ...(d.focus ? { focus: d.focus } : {}), ...(d.attach ? { attach: d.attach } : {}), revise: id, feedback: String(b.feedback ?? '').slice(0, 4000) };
    return { job: jobs.enqueue('ingest', params) };
  });

  r('POST', '/api/drafts/:id/discard', async (req, res, { id }) => ({ draft: publicDraft(await setDraftStatus(store, id, 'discarded')) }));

  // ------------------------------------------------------------- generate, jobs, config

  r('POST', '/api/generate', async req => {
    const b = await readJSON(req);
    const s = await snap();
    if (b.concepts) { // for one quiz
      const { filters: f } = quizRequest(s, { filters: b });
      if (!f.concepts.length) throw bad('Choose at least one concept');
      return { job: jobs.enqueue('generate', { title: String(b.title ?? 'a quiz').slice(0, 80), concepts: f.concepts.map(c => s.index.resolve(c)), n: int(b.n, 1, 50, 5),
        ...(f.sources?.length ? { sources: f.sources } : {}), ...(f.types?.length ? { types: f.types } : {}), ...(f.style ? { style: f.style } : {}),
        ...(b.request ? { request: String(b.request).slice(0, 2000) } : {}) }) };
    }
    const topic = String(b.topic ?? '').replace(/^\/+|\/+$/g, '');
    if (!s.concepts.some(c => c.topic === topic || c.topic.startsWith(topic + '/'))) throw bad(`No concepts in topic "${topic}"`);
    if (b.source && !s.sources.some(x => x.id === b.source)) throw bad(`No source ${b.source}`);
    const n = int(b.n, 1, 100, s.config.generate?.default_n ?? 20);
    return { job: jobs.enqueue('generate', { topic, n, ...(b.source ? { source: b.source } : {}) }) };
  });

  r('GET', '/api/jobs', async (req, res, p, url) => ({ jobs: jobs.list({ limit: int(url.searchParams.get('limit'), 1, 200, 50) }) }));

  r('GET', '/api/jobs/:id', async (req, res, { id }) => {
    const j = jobs.get(id);
    if (!j) throw notFound(`No job ${id}`);
    const { _abort, key, ...rest } = j;
    return { job: rest };
  });

  r('POST', '/api/jobs/:id/cancel', async (req, res, { id }) => {
    const j = jobs.cancel(id);
    if (!j) throw notFound(`No job ${id}`);
    return { ok: true };
  });

  // Study focus: { topic, priority?, archived? } or { concept, archived }.
  r('PUT', '/api/focus', async req => {
    const b = await readJSON(req);
    const s = await snap();
    const today = isoLocal().slice(0, 10);
    const doc = await store.updateFocus(d => {
      d.topics ??= {}; d.concepts ??= {};
      if (b.topic) {
        if (!s.concepts.some(c => c.topic === b.topic || c.topic.startsWith(b.topic + '/'))) throw bad(`No topic ${b.topic}`);
        const t = { ...(d.topics[b.topic] ?? {}) };
        if (b.priority !== undefined) {
          if (b.priority !== null && !PRIORITIES.includes(b.priority)) throw bad(`priority must be one of ${PRIORITIES.join(', ')}`);
          if (!b.priority || b.priority === 'normal') delete t.priority; else t.priority = b.priority;
        }
        if (b.archived !== undefined) { if (b.archived) t.archived = today; else delete t.archived; }
        if (Object.keys(t).length) d.topics[b.topic] = t; else delete d.topics[b.topic];
      } else if (b.concept) {
        const id = s.index.resolve(b.concept);
        if (!id) throw bad(`No concept ${b.concept}`);
        if (b.archived) d.concepts[id] = { archived: today }; else delete d.concepts[id];
      } else throw bad('Send { topic, priority?, archived? } or { concept, archived }');
      return d;
    });
    return { focus: doc };
  });

  r('GET', '/api/config', async () => ({ config: (await snap()).config, automation_defaults: AUTOMATION_DEFAULTS }));

  r('PUT', '/api/config', async req => {
    const b = await readJSON(req);
    if (!b.config || typeof b.config !== 'object') throw bad('Send { config }');
    try { await store.writeConfig(b.config); } catch (e) { throw bad(e.message); }
    return { config: (await store.snapshot({ fresh: true })).config };
  });
}
