// Adds questions for a topic, and rewrites the topic's flagged questions. One `claude -p` call
// with read access to notes/ only. Every question is validated before it is appended.
import { validate, checkQuestion } from '../../core/schema.js';
import { normalizeAnswer, inTopic, isoLocal } from '../../core/util.js';
import { sectionOf, citations } from '../../core/markdown.js';
import { makeFocus } from '../../core/focus.js';
import { loadPrompt, loadSchemas } from '../store.js';
import { PATHS } from '../repo.js';
import { learnerPath, LEARNER_INDEX, LEARNER_DIR } from '../../core/learner.js';

export const GEN_ITEM = {
  type: 'object',
  required: ['type', 'concepts', 'difficulty', 'prompt', 'explanation', 'source'],
  properties: {
    type: { type: 'string', enum: ['mc', 'cloze', 'short', 'long'] },
    concepts: { type: 'array', items: { type: 'string' } },
    difficulty: { type: 'integer' },
    prompt: { type: 'string' },
    explanation: { type: 'string' },
    source: { type: 'string' },
    options: { type: 'array', items: { type: 'string' } },
    answer: { type: 'integer' },
    text: { type: 'string' },
    accept: { type: 'array', items: { type: 'string' } },
    key_points: { type: 'array', items: { type: 'object', required: ['point', 'concept'], properties: { point: { type: 'string' }, concept: { type: 'string' } } } },
    model_answer: { type: 'string' },
    replaces: { type: 'string' },
  },
};
export const GEN_OUT = { type: 'object', required: ['questions'], properties: { questions: { type: 'array', items: GEN_ITEM } } };
const QUESTION_FIELDS = ['type', 'concepts', 'difficulty', 'prompt', 'explanation', 'source', 'options', 'answer', 'text', 'accept', 'key_points', 'model_answer'];

export const STYLE_TEXT = {
  interview: 'Follow "What to ask" in CLAUDE.md: ask what an interviewer, or a senior colleague, would care\nthat someone understands. Favour why, when, trade-offs, what goes wrong and realistic scenarios\nover definitions.',
  learn: 'These questions are for learning the material, not for an interview. Follow "Questions for learning"\nin CLAUDE.md: check that the learner understood the main ideas and can recall and connect them.',
};

/** Split n across types by the configured mix (largest remainder). */
export function typeCounts(n, mix = {}) {
  let m = Object.fromEntries(Object.entries(mix).filter(([, v]) => v > 0));
  if (!Object.keys(m).length) m = { mc: 1 };
  const total = Object.values(m).reduce((a, b) => a + b, 0);
  const raw = Object.fromEntries(Object.entries(m).map(([k, v]) => [k, (n * v) / total]));
  const out = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, Math.floor(v)]));
  const left = n - Object.values(out).reduce((a, b) => a + b, 0);
  Object.keys(raw).sort((a, b) => (raw[b] - out[b]) - (raw[a] - out[a])).slice(0, left).forEach(k => out[k]++);
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v));
}

/**
 * Give validated questions their ids and append them; a question that `replaces` a flagged one
 * also retires it. Ids are assigned under the lock from the pool as it is now, so concurrent
 * writers can't collide. items: [{ q, replaces? }]. Returns the retire events written.
 */
export async function appendNewQuestions(store, items) {
  const retires = [];
  if (!items.length) return retires;
  await store.repo.transaction(async () => {
    const { records } = await store.repo.readJSONL(PATHS.pool);
    let next = records.reduce((m, r) => Math.max(m, Number(/^q-(\d+)$/.exec(r.id ?? '')?.[1] ?? 0)), 0) + 1;
    for (const a of items) {
      a.q.id = `q-${String(next++).padStart(4, '0')}`;
      if (a.replaces) retires.push({ type: 'retire', question_id: a.replaces, replaced_by: a.q.id });
    }
    await store.appendQuestions(items.map(a => a.q));
    await store.appendEvents(retires);
  });
  return retires;
}

/** Sources a question draws on: citations in the note section it cites, else the note's frontmatter. */
export function sourcesFor(q, snap) {
  const [path, anchor] = q.source.split('#');
  const text = snap.noteText.get(path);
  if (!text) return [];
  const known = new Set(snap.sources.map(s => s.id));
  let ids = citations(sectionOf(text, anchor));
  if (!ids.length) {
    const fm = snap.notes.get(path)?.meta?.sources;
    ids = Array.isArray(fm) ? fm : fm ? [fm] : [];
  }
  return ids.filter(id => known.has(id));
}

const promptText = q => (q.type === 'cloze' ? q.text : q.prompt) ?? '';

/**
 * Check questions Claude wrote against the schema, their concepts, their note section and the pool.
 * `ids` are the concepts they may test. Returns { accepted: [{ q, replaces }], rejected: [[index, why]] }.
 */
export async function checkQuestions(list, snap, { ids, style = 'interview', sourceIds = [], flaggedIds = new Set(), where = 'this quiz' }) {
  const schemas = await loadSchemas();
  const resolve = c => snap.index.resolve(c);
  const today = isoLocal().slice(0, 10);
  const accepted = [], rejected = [], rewritten = new Set();
  const seenPrompts = new Set(snap.rawPool.map(q => normalizeAnswer(promptText(q))));
  for (const [i, raw] of (list ?? []).entries()) {
    if (!raw || typeof raw !== 'object') { rejected.push([i, 'not an object']); continue; }
    const q = { v: 1, id: 'q-0000', type: raw.type };
    for (const k of QUESTION_FIELDS) if (k in raw && k !== 'type') q[k] = raw[k];
    q.concepts = (q.concepts ?? []).map(c => resolve(c) ?? c);
    for (const kp of q.key_points ?? []) if (kp && typeof kp === 'object') kp.concept = resolve(kp.concept) ?? kp.concept;
    Object.assign(q, { ...(style === 'learn' ? { style } : {}), created: today, generator: 'claude-p' });
    const errs = validate(schemas.question, q);
    if (!errs.length) {
      errs.push(...checkQuestion(q, snap.index));
      const [p, a] = q.source.split('#');
      const note = snap.notes.get(p);
      if (!note) errs.push(`source: ${p} does not exist`);
      else if (a && !note.anchors.has(a)) errs.push(`source: no heading with anchor #${a} in ${p}`);
      else {
        const src = sourcesFor(q, snap);
        if (src.length) q.sources = src;
        if (sourceIds.length && !src.some(id => sourceIds.includes(id))) errs.push(`its section does not cite ${sourceIds.join(' or ')}`);
      }
    }
    if (!q.concepts.some(c => ids.has(c))) errs.push(`tests no concept in ${where}`);
    const key = normalizeAnswer(promptText(q));
    if (seenPrompts.has(key)) errs.push('duplicates an existing question');
    if (raw.replaces != null) {
      if (!flaggedIds.has(raw.replaces)) errs.push(`replaces "${raw.replaces}", which is not a flagged question in this topic`);
      else if (rewritten.has(raw.replaces)) errs.push(`second rewrite of "${raw.replaces}"`);
    }
    if (errs.length) { rejected.push([i, errs.join('; ')]); continue; }
    seenPrompts.add(key);
    accepted.push({ q, replaces: raw.replaces ?? null });
    if (raw.replaces) rewritten.add(raw.replaces);
  }
  return { accepted, rejected };
}

/**
 * params: { topic, n?, source? }, or for one quiz { concepts, n, sources?, style?, types?, request? }:
 * `request` is what the learner typed, so the questions can lean the way they asked.
 */
export async function generate(ctx, { store, claude }, { dryRun = false } = {}) {
  const snap = await store.snapshot({ fresh: true });
  await store.derivedReady();
  const named = ctx.params.concepts ? new Set(ctx.params.concepts) : null;
  const sourceIds = ctx.params.sources ?? (ctx.params.source ? [ctx.params.source] : []);
  const style = ctx.params.style === 'learn' ? 'learn' : 'interview';
  const asked = String(ctx.params.topic ?? '').replace(/^\/+|\/+$/g, '');
  let concepts = snap.concepts.filter(c => (named ? named.has(c.id) : inTopic(c.topic, asked)));
  // Archived concepts aren't studied, so a topic's questions go to the others.
  const focus = makeFocus(snap.focus, snap.concepts);
  if (!named && concepts.some(c => !focus.ownArchived(c.id))) concepts = concepts.filter(c => !focus.ownArchived(c.id));
  const topicList = [...new Set(concepts.map(c => c.topic))].sort();
  const topic = named ? topicList.join(', ') : asked;
  if (!concepts.length) {
    const known = [...new Set(snap.concepts.map(c => c.topic))].sort();
    throw new Error(`No concepts in topic "${topic}". Known topics: ${known.join(', ') || '(none)'}`);
  }
  const unknown = sourceIds.find(id => !snap.sources.some(s => s.id === id));
  if (unknown) throw new Error(`Unknown source "${unknown}"`);
  const n = ctx.params.n ?? snap.config.generate?.default_n ?? 20;
  const ids = new Set(concepts.map(c => c.id));
  const resolve = c => snap.index.resolve(c);
  const qConcepts = q => new Set(q.concepts.map(resolve).filter(Boolean));
  const meta = id => snap.state.questions[id];

  const active = snap.questions.filter(q => !meta(q.id)?.retired && [...qConcepts(q)].some(c => ids.has(c)));
  const flagged = active.filter(q => meta(q.id)?.flagged);
  const count = Object.fromEntries(concepts.map(c => [c.id, 0]));
  for (const q of active) if (!meta(q.id)?.flagged) for (const c of qConcepts(q)) if (c in count) count[c]++;

  const flagsBy = new Map();
  for (const e of snap.events) if (e.type === 'flag') (flagsBy.get(e.question_id) ?? flagsBy.set(e.question_id, []).get(e.question_id)).push(e);

  const notePaths = [...new Set([...concepts.map(c => c.note.split('#')[0]),
    ...(named ? [] : [...snap.notes.keys()]).filter(p => inTopic(p.replace(/^notes\//, '').replace(/\.md$/, ''), topic))])].sort();
  const conceptLines = concepts.map(c => `- \`${c.id}\`: ${c.title} (${count[c.id]} question${count[c.id] === 1 ? '' : 's'}; note ${c.note}; related: ${c.related.join(', ') || 'none'})`).join('\n');
  const existing = active.map(q => `- [${q.type}] ${promptText(q)}`).join('\n') || '(none)';
  const counts = typeCounts(n, ctx.params.types?.length ? Object.fromEntries(ctx.params.types.map(t => [t, 1])) : snap.config.generate?.type_mix);
  const mix = Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ');
  const flaggedText = flagged.length ? 'Also rewrite each of these flagged questions, fixing the problem described. Return each rewrite as an extra question (in addition to the new ones) with `replaces` set to the flagged ID:\n\n' +
    flagged.map(q => {
      const reasons = (flagsBy.get(q.id) ?? []).map(f => f.reason + (f.note ? `: ${f.note}` : '')).join('; ');
      const body = Object.fromEntries(QUESTION_FIELDS.filter(k => k in q).map(k => [k, q[k]]));
      return `### ${q.id} (flagged: ${reasons})\n\`\`\`json\n${JSON.stringify(body, null, 2)}\n\`\`\``;
    }).join('\n\n') : '';
  const sourceText = sourceIds.length ? `Only write questions answerable from material the notes cite to ${sourceIds.map(id => `\`${id}\``).join(' or ')} (citations like [@${sourceIds[0]} ...]). Cite as \`source\` a section that carries such a citation. Skip concepts that have no such material.` : '';
  const requestText = ctx.params.request ? `The learner asked for this quiz in these words; lean the questions that way, within the rules:\n\n> ${ctx.params.request.replace(/\n/g, '\n> ')}` : '';

  const format = await loadPrompt('question-format');
  const prompt = (await loadPrompt('generate'))
    .replace('{{TOPIC}}', topic)
    .replace('{{FORMAT}}', () => format)
    .replace('{{NOTES}}', notePaths.map(p => `- ${p}`).join('\n'))
    .replace('{{CONCEPTS}}', conceptLines)
    .replace('{{N}}', String(n))
    .replace('{{MIX}}', mix)
    .replace('{{LEARNER}}', () => [LEARNER_INDEX, ...topicList.map(learnerPath)].map(p => `- ${p}`).join('\n'))
    .replace('{{STYLE}}', () => STYLE_TEXT[style])
    .replace('{{REQUEST}}', () => requestText)
    .replace('{{EXISTING}}', () => existing)
    .replace('{{SOURCE}}', sourceText)
    .replace('{{FLAGGED}}', flaggedText);

  ctx.log(`Topic ${topic}: ${concepts.length} concepts, ${active.length - flagged.length} active questions, ${flagged.length} flagged. Asking for ${n} (${mix})${flagged.length ? ` + ${flagged.length} rewrite(s)` : ''}${sourceIds.length ? `, from ${sourceIds.join(', ')}` : ''}.`);
  if (dryRun) return { summary: 'Dry run', result: { prompt } };

  ctx.progress(`Writing ${n} question${n === 1 ? '' : 's'} for ${topic}`);
  const out = await claude({
    prompt, schema: GEN_OUT, cwd: store.repo.root, tools: ['Read', 'Glob', 'Grep'],
    allowed: ['notes', LEARNER_DIR].flatMap(d => ['Read', 'Glob', 'Grep'].map(t => `${t}(./${d}/**)`)), files: [...snap.notes.keys(), LEARNER_INDEX, ...topicList.map(learnerPath)], model: snap.config.generate?.model ?? null, signal: ctx.signal,
    onProgress: p => ctx.log(p.text),
  });
  ctx.cost(out.cost_usd, out.tokens);
  ctx.progress('Checking questions');

  const { accepted, rejected } = await checkQuestions(out.payload?.questions, snap, { ids, style, sourceIds, flaggedIds: new Set(flagged.map(q => q.id)), where: topic });
  const rewritten = new Set(accepted.map(a => a.replaces).filter(Boolean));
  const retires = await appendNewQuestions(store, accepted);

  const byType = {};
  for (const { q } of accepted) byType[q.type] = (byType[q.type] ?? 0) + 1;
  for (const [i, why] of rejected) ctx.log(`rejected #${i}: ${why}`);
  const missed = flagged.filter(q => !rewritten.has(q.id)).map(q => q.id);
  if (missed.length) ctx.log(`flagged questions not rewritten: ${missed.join(', ')}`);
  ctx.log(`model: ${out.model}`);
  const summary = `Added ${accepted.length} question${accepted.length === 1 ? '' : 's'} to ${topic}` +
    (Object.keys(byType).length ? ` (${Object.entries(byType).map(([k, v]) => `${v} ${k}`).join(', ')})` : '') +
    (retires.length ? `, rewrote ${retires.length} flagged` : '') + (rejected.length ? `, rejected ${rejected.length}` : '');
  if (!accepted.length && rejected.length) throw new Error(`${summary}. See the log for reasons.`);
  return { summary, result: { topic, accepted: accepted.map(a => a.q.id), rejected: rejected.length, rewritten: [...rewritten], model: out.model } };
}
