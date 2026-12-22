// Source -> draft notes and concepts (ingest), and large source -> list of parts (plan).
// Claude gets read-only access to the source's folder and notes/; it returns structured output and
// the server merges, validates and stores it as a draft for the learner to approve.
import { randomUUID } from 'node:crypto';
import { inTopic, isoLocal } from '../../core/util.js';
import { noteInfo } from '../../core/markdown.js';
import { topicErrors, topicSummary, AREAS } from '../../core/topics.js';
import { loadPrompt } from '../store.js';
import { LEARNER_DIR, LEARNER_INDEX } from '../../core/learner.js';
import { applyDraft } from './attach.js';
import { GEN_ITEM } from './generate.js';
import { STYLES } from '../../core/select.js';
import { mergeDraft, draftPath, setDraftStatus } from '../drafts.js';

export const INGEST_OUT = {
  type: 'object',
  required: ['summary', 'remaining', 'notes', 'concepts'],
  properties: {
    summary: { type: 'string' },
    remaining: { type: 'string' },
    notes: { type: 'array', items: { type: 'object', required: ['path', 'topic', 'body'], properties: { path: { type: 'string' }, topic: { type: 'string' }, body: { type: 'string' } } } },
    concepts: {
      type: 'array',
      items: {
        type: 'object', required: ['id', 'title', 'topic', 'note', 'related'],
        properties: { id: { type: 'string' }, title: { type: 'string' }, topic: { type: 'string' }, note: { type: 'string' }, related: { type: 'array', items: { type: 'string' } } },
      },
    },
  },
};

/** An attachment is read and quizzed in one call, so its questions come back with the notes. */
const ATTACH_OUT = { ...INGEST_OUT, required: [...INGEST_OUT.required, 'style', 'questions'],
  properties: { ...INGEST_OUT.properties, style: { type: 'string', enum: STYLES }, questions: { type: 'array', items: GEN_ITEM } } };
const NOTHING_NEW = 'the draft adds no notes and no concepts';

export const PLAN_OUT = {
  type: 'object',
  required: ['summary', 'topic', 'parts'],
  properties: {
    summary: { type: 'string' },
    topic: { type: 'string' },
    parts: { type: 'array', items: { type: 'object', required: ['label', 'focus'], properties: { label: { type: 'string' }, focus: { type: 'string' } } } },
  },
};

function sourceOf(files, id) {
  const s = (files.sourcesDoc.sources ?? []).find(x => x.id === id);
  if (!s) throw new Error(`Unknown source "${id}"`);
  return s;
}

/** The files Claude works from: not the original PDF (up to 300 MB) when its text was extracted. */
const readable = s => s.files.filter(f => f === s.text || !f.endsWith('/original.pdf'));

function sourceFields(s) {
  const all = readable(s);
  const files = all.length > 40 ? [...all.slice(0, 40), `… and ${all.length - 40} more under sources/${s.id}/ (see ${s.text})`] : all;
  return {
    '{{SOURCE_ID}}': s.id, '{{TITLE}}': s.title, '{{KIND}}': s.kind, '{{TRUST}}': s.trust,
    '{{ORIGIN}}': s.origin ?? 'not recorded', '{{VERSION}}': s.version ?? `retrieved ${s.retrieved ?? s.added}`,
    '{{DESCRIPTION}}': s.description ?? 'none', '{{FILES}}': files.map(f => `- ${f}`).join('\n'), '{{TEXT}}': s.text,
  };
}

const fill = (template, fields) => Object.entries(fields).reduce((t, [k, v]) => t.split(k).join(v), template);

/** Read-only access to the given sources' folders and to notes/. */
function readOnly(...sourceIds) {
  return {
    tools: ['Read', 'Glob', 'Grep'],
    allowed: [...sourceIds.flatMap(id => [`Read(./sources/${id}/**)`, `Glob(./sources/${id}/**)`, `Grep(./sources/${id}/**)`]), 'Read(./notes/**)', 'Glob(./notes/**)', 'Grep(./notes/**)', `Read(./${LEARNER_DIR}/**)`],
  };
}

/** The "## The sources" block of the ingest prompt. */
function sourcesBlock(sources) {
  const one = s => {
    const f = sourceFields(s);
    return [`### \`${s.id}\`: ${s.title}`, '',
      `- Cite as \`[@${s.id} ...]\`. Kind ${s.kind}, trust ${s.trust}.`,
      `- Origin: ${f['{{ORIGIN}}']}. Version: ${f['{{VERSION}}']}.`,
      `- Notes about it: ${f['{{DESCRIPTION}}']}`,
      `- Files, relative to your working directory (start with \`${s.text}\`):`, '',
      f['{{FILES}}']].join('\n');
  };
  if (sources.length === 1) return one(sources[0]);
  return [`These ${sources.length} sources are closely related and are being ingested together. Write one set of notes from all of them:`,
    '- Merge material they share into a single concept and section, citing every source that supports it, e.g. `[@a §Caching] [@b p. 12]`.',
    '- Keep what only one source covers, cited to that source.',
    '- Where they disagree, keep both claims in a `> Conflict:` block, as CLAUDE.md describes. Prefer the higher-trust source in the main text.',
    '', ...sources.map(one)].join('\n\n');
}

/** params: { source_id, goal? } -> writes source.plan */
export async function plan(ctx, { store, claude }) {
  const files = await store.files();
  const s = sourceOf(files, ctx.params.source_id);
  const topics = [...new Set((files.conceptsDoc.concepts ?? []).map(c => c.topic))].sort();
  const prompt = fill(await loadPrompt('plan'), {
    ...sourceFields(s),
    '{{GOAL}}': ctx.params.goal ? `The learner's goal for this source: ${ctx.params.goal}` : '',
    '{{TOPICS}}': topics.length ? topics.map(t => `\`${t}\``).join(', ') : '(none yet)',
  });
  ctx.progress(`Planning ${s.title}`);
  const out = await claude({ prompt, schema: PLAN_OUT, cwd: store.repo.root, ...readOnly(s.id), files: [...readable(s), ...files.notes.keys()], model: files.config.ingest?.model ?? null, signal: ctx.signal, onProgress: p => ctx.log(p.text) });
  ctx.cost(out.cost_usd, out.tokens);
  const parts = (out.payload.parts ?? []).filter(p => p.label?.trim() && p.focus?.trim()).slice(0, 200)
    .map((p, i) => ({ id: `p${String(i + 1).padStart(2, '0')}`, label: p.label.trim().slice(0, 120), focus: p.focus.trim() }));
  if (!parts.length) throw new Error('Claude returned no parts');
  const topic = !topicErrors(out.payload.topic ?? '').length ? out.payload.topic : s.topic;
  await store.updateSources(doc => {
    const x = doc.sources.find(y => y.id === s.id);
    x.plan = { created: isoLocal(), summary: String(out.payload.summary ?? '').trim(), topic: topic ?? null, parts };
    if (!x.topic && topic) x.topic = topic;
    return doc;
  });
  return { summary: `Planned ${parts.length} part${parts.length === 1 ? '' : 's'} for "${s.title}"`, result: { source_id: s.id, parts: parts.length } };
}

/** What an attachment changes about an ingest: a few concepts at once, with their questions. */
async function attachBrief(a) {
  return '\n\n' + fill(await loadPrompt('attach'), {
    '{{REQUEST}}': a.request ? `The learner's words when they attached it:\n\n> ${a.request.replace(/\n/g, '\n> ')}` : 'The learner attached it without saying why.',
    '{{SCOPE}}': a.rest ? 'The most important part is done already; its concepts are in the list of existing concepts. Now cover the rest, at most 12 concepts.'
      : 'The learner is waiting to start, so be quick: read only what you need. Cover the 6 or fewer concepts that matter most for what they asked, and put the rest in `remaining`.',
    '{{FORMAT}}': await loadPrompt('question-format'),
  });
}

/** The sources an ingest job covers: params.source_ids, or the older single params.source_id. */
export const ingestSourceIds = p => [...new Set(p.source_ids ?? [p.source_id])].filter(Boolean);

/**
 * params: { source_ids (or source_id), topic, focus?, part?, revise?: draft id, feedback?,
 *   attach?: { id, request?, once?, rest? } }  (attach: from the ask bar; see attach.js)
 * The first source is the primary one: a `part` refers to its plan, and the draft is filed under it.
 * -> drafts/<id>.json with status "pending"
 */
export async function ingest(ctx, { store, claude }) {
  const p = ctx.params;
  await store.snapshot(); // brings derived/learner/ up to date
  await store.derivedReady();
  let files = await store.files();
  const ids = ingestSourceIds(p);
  if (!ids.length) throw new Error('Choose at least one source');
  const sources = ids.map(id => sourceOf(files, id));
  const s = sources[0];
  // No topic given: Claude chooses, by the "Choosing topics" rules in CLAUDE.md.
  const topic = String(p.topic ?? '').trim() || null;
  const inUse = new Set((files.conceptsDoc.concepts ?? []).map(c => c.topic));
  if (topic && !inUse.has(topic) && topicErrors(topic).length) throw new Error(topicErrors(topic)[0]);
  const part = p.part ? s.plan?.parts?.find(x => x.id === p.part) : null;
  const focus = p.focus?.trim() || part?.focus || null;
  let previous = null;
  if (p.revise) {
    previous = await store.repo.readJSON(draftPath(p.revise));
    if (previous.status !== 'pending') throw new Error(`Draft ${p.revise} is ${previous.status}; only a pending draft can be revised`);
  }

  const concepts = files.conceptsDoc.concepts ?? [];
  const conceptLines = concepts.map(c => `- \`${c.id}\` ${c.title} (${c.topic})`).join('\n') || '(none yet)';
  const notesHere = [...files.notes.keys()].filter(path => !topic || inTopic(path.replace(/^notes\//, '').replace(/\.md$/, ''), topic));
  const headingsOf = path => noteInfo(files.notes.get(path)).headings.filter(h => h.level <= 2).map(h => h.text).join(' · ');
  const noteLines = notesHere.slice(0, 400).map(path => `- ${path}: ${headingsOf(path)}`).join('\n') || '(none yet)';
  const summary = topicSummary(concepts);
  const topicLines = summary.map(t => `- \`${t.topic}\` (${t.concepts.length} concept${t.concepts.length === 1 ? '' : 's'}): ${t.concepts.slice(0, 8).join(', ')}${t.concepts.length > 8 ? ', …' : ''}`).join('\n');
  const hints = [...new Set(sources.map(x => x.plan?.topic ?? x.topic).filter(Boolean))];
  const placement = topic
    ? `Put the notes under the topic \`${topic}\`: either \`notes/${topic}.md\`, or \`notes/${topic}/<name>.md\` when the material is large. Give every note's \`topic\` as \`${topic}\`.`
    : ['Choose the topic or topics for the notes yourself, following "Choosing topics" in CLAUDE.md exactly. In short: `<area>/<subject>`; reuse an existing topic when the material is about the same subject, and an existing area when it belongs to that field; name the subject, never the source; one subject, one topic. Material on clearly different subjects may go into different topics. Each note goes at `notes/<topic>.md` or `notes/<topic>/<name>.md`, with its `topic` set.',
      '', `A new topic's area must be an existing area or one of: ${AREAS.join(', ')}. Its subject is a subject (docker, gcp, linux, rust), never an aspect (setup, administration, provisioning) or a document word (guide, notes, questions); aspects become note names inside the subject's topic. Prefer few topics: one or two concepts on a side subject go in the nearest broader topic.`,
      '', 'Existing topics:', '', topicLines || '(none yet)',
      ...(hints.length ? ['', `Earlier suggestions for these sources, which you may use if they follow the rules: ${hints.map(h => `\`${h}\``).join(', ')}.`] : [])].join('\n');
  const revision = previous ? [
    '## Revise your previous draft',
    'You produced the draft below. Revise it according to the learner\'s feedback and return the complete revised output (all notes and concepts, not only the changes).',
    `Feedback: ${p.feedback?.trim() || '(none given: fix any problems you see)'}`,
    '```json', JSON.stringify(previous.output, null, 2), '```',
  ].join('\n') : '';

  const multi = sources.length > 1;
  const base = fill(await loadPrompt('ingest'), {
    '{{SOURCES}}': sourcesBlock(sources),
    '{{FOCUS}}': focus ? `Cover only this part${multi ? ' of the sources' : ` of the source${part ? ` (${s.title})` : ''}`}: ${focus}` : multi ? 'Cover all of these sources.' : 'Cover the whole source.',
    '{{SUMMARY_EXTRA}}': multi ? ', including what each source contributed' : '',
    '{{PLACEMENT}}': placement,
    '{{NOTES_INTRO}}': topic ? 'Existing notes in this topic, with their main headings.' : 'Existing notes, with their main headings.',
    '{{CONCEPTS}}': conceptLines, '{{NOTES}}': noteLines, '{{REVISION}}': revision,
  });
  const brief = p.attach ? await attachBrief(p.attach) : '';
  const label = multi ? `${sources.length} sources` : `"${s.title}"`;

  let output = null, merged = null, prompt = base + brief, model = null;
  for (const tryNo of [1, 2]) {
    ctx.progress(tryNo === 1 ? `Reading ${multi ? `${sources.length} sources` : s.title}${focus ? ` (${part?.label ?? 'focus'})` : ''}` : 'Fixing problems in the draft');
    const out = await claude({ prompt, schema: p.attach ? ATTACH_OUT : INGEST_OUT, cwd: store.repo.root, ...readOnly(...ids), files: [...sources.flatMap(readable), ...files.notes.keys(), LEARNER_INDEX], model: files.config.ingest?.model ?? null, signal: ctx.signal, onProgress: x => ctx.log(x.text) });
    ctx.cost(out.cost_usd, out.tokens);
    model = out.model;
    output = out.payload;
    files = await store.files();
    merged = mergeDraft(files, sources, output, { topic });
    if (p.attach && merged.errors.length === 1 && merged.errors[0] === NOTHING_NEW) merged.errors = []; // the notes cover it already
    ctx.log(`draft: ${merged.concepts.filter(c => c.status === 'new').length} new concept(s), ${merged.notes.length} note(s), ${merged.errors.length} problem(s)`);
    if (!merged.errors.length) break;
    for (const e of merged.errors.slice(0, 20)) ctx.log(`problem: ${e}`);
    if (tryNo === 1) {
      prompt = `${base}${brief}\n\n## Problems with your first attempt\n\nYour output below failed validation. Fix every problem and return the complete corrected output.\n\n${merged.errors.map(e => `- ${e}`).join('\n')}\n\n\`\`\`json\n${JSON.stringify(output, null, 2)}\n\`\`\``;
    }
  }

  const id = `${s.id.slice(0, 30)}-${isoLocal().slice(0, 10).replace(/-/g, '')}-${randomUUID().slice(0, 6)}`;
  const draft = {
    v: 1, id, status: 'pending', created: isoLocal(), source_id: s.id, source_ids: ids,
    topic: topic ?? merged.topics[0]?.topic ?? null, topic_mode: topic ? 'given' : 'auto', topics: merged.topics, focus, part: part?.id ?? null,
    revision_of: previous?.id ?? null, feedback: p.feedback ?? null, job_id: ctx.job.id, model,
    summary: String(output.summary ?? '').trim(), remaining: String(output.remaining ?? '').trim(),
    ...(p.attach ? { attach: p.attach } : {}),
    notes: merged.notes, concepts: merged.concepts, errors: merged.errors, warnings: merged.warnings, output,
  };
  await store.repo.writeJSON(draftPath(id), draft);
  if (previous) await setDraftStatus(store, previous.id, 'superseded');
  if (p.attach) {
    const result = { attach_id: p.attach.id, draft_id: id, source_ids: ids, title: multi ? `${sources.length} sources` : s.title, style: output.style, remaining: draft.remaining };
    const check = [...merged.errors, ...merged.warnings];
    // Added without asking only when nothing at all looks off; Undo takes it out of study again.
    if (check.length) return { summary: `Notes for ${label} need a look`, result: { ...result, approved: false, errors: merged.errors.length, check: check.slice(0, 10) } };
    const out = await applyDraft(store, id, { log: ctx.log });
    return { summary: `Added ${label}: ${out.newConcepts.length} concepts, ${out.questions.length} questions`, result: { ...result, approved: true, concepts: out.concepts, new_concepts: out.newConcepts.length, questions: out.questions.length } };
  }
  const n = merged.concepts.filter(c => c.status === 'new').length;
  return {
    summary: `Draft ready for ${label}: ${n} new concept${n === 1 ? '' : 's'} in ${merged.notes.length} note${merged.notes.length === 1 ? '' : 's'}${topic ? '' : ` under ${merged.topics.map(t => t.topic).join(', ') || 'no topic'}`}${merged.errors.length ? `, ${merged.errors.length} problem(s) to fix` : ''}`,
    result: { draft_id: id, source_id: s.id, source_ids: ids, errors: merged.errors.length },
  };
}
