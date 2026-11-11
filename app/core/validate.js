// Whole-knowledge-base validation. Pure: the caller reads the files and passes their contents.
// Used by the server on every load, by `node app/cli.js validate`, and to check ingest drafts
// before they are written.
import { validate, conceptIndex, checkQuestion, checkConcepts } from './schema.js';
import { noteInfo } from './markdown.js';

/**
 * @param {object} kb
 * @param {object} kb.schemas      { config, concepts, question, event, sources }
 * @param {object} kb.config
 * @param {object} kb.conceptsDoc  concepts.json
 * @param {object} kb.sourcesDoc   sources.json ({ v: 1, sources: [] } when absent)
 * @param {{records: Array, errors: Array}} kb.pool  questions/pool.jsonl
 * @param {{records: Array, errors: Array}} kb.log   log/attempts.jsonl
 * @param {Map<string, string>} kb.notes  note path (notes/...) -> text
 * @param {Set<string>} [kb.sourceFiles]  existing paths under sources/, to check the registry
 * @returns {{ errors: string[], warnings: string[], questions: Array, events: Array, notes: Map }}
 *   questions and events are the records that passed validation; invalid ones are left out so
 *   they are never asked or replayed.
 */
export function validateKB({ schemas, config, conceptsDoc, sourcesDoc, pool, log, notes, sourceFiles }) {
  const errors = [], warnings = [];
  const info = new Map([...notes].map(([p, t]) => [p, noteInfo(t)]));
  const anchorError = ref => {
    const [path, anchor] = ref.split('#');
    if (path.split('/').includes('..')) return `${ref}: path may not contain ..`;
    const n = info.get(path);
    if (!n) return `${path} does not exist`;
    if (anchor && !n.anchors.has(anchor)) return `${ref}: no heading with anchor #${anchor}`;
    return null;
  };

  errors.push(...validate(schemas.config, config).map(e => `config.json ${e}`));

  // Sources
  sourcesDoc ??= { v: 1, sources: [] };
  errors.push(...validate(schemas.sources, sourcesDoc).map(e => `sources.json ${e}`));
  const sourceIds = new Set();
  for (const s of sourcesDoc.sources ?? []) {
    if (sourceIds.has(s.id)) errors.push(`sources.json: duplicate id "${s.id}"`);
    sourceIds.add(s.id);
    if (sourceFiles) {
      for (const f of [...(s.files ?? []), s.text].filter(Boolean)) {
        if (!sourceFiles.has(f)) errors.push(`sources.json: ${s.id} file ${f} is missing`);
      }
    }
  }
  const checkSources = (ids, where) => {
    for (const id of ids ?? []) if (!sourceIds.has(id)) errors.push(`${where}: source "${id}" is not in sources.json`);
  };

  // Concepts
  errors.push(...validate(schemas.concepts, conceptsDoc).map(e => `concepts.json ${e}`));
  const concepts = conceptsDoc.concepts ?? [];
  errors.push(...checkConcepts(conceptsDoc).map(e => `concepts.json: ${e}`));
  const index = conceptIndex(concepts);
  for (const c of concepts) {
    checkSources(c.sources, `concepts.json: ${c.id}`);
    if (typeof c.note !== 'string') continue;
    const err = anchorError(c.note);
    if (err) { errors.push(`concepts.json: ${c.id} note ${err}`); continue; }
    const n = info.get(c.note.split('#')[0]);
    if (!(n.meta.concepts ?? []).includes(c.id)) warnings.push(`${c.note.split('#')[0]}: frontmatter does not list ${c.id}`);
    if (n.meta.topic && n.meta.topic !== c.topic) warnings.push(`concepts.json: ${c.id} has topic ${c.topic} but its note is ${n.meta.topic}`);
  }

  // Notes
  for (const [path, n] of [...info].sort(([a], [b]) => a.localeCompare(b))) {
    if (!Object.keys(n.meta).length) { warnings.push(`${path}: no frontmatter`); continue; }
    for (const id of asList(n.meta.concepts)) if (!index.resolve(id)) errors.push(`${path}: frontmatter concept "${id}" is not in concepts.json`);
    checkSources(asList(n.meta.sources), `${path} frontmatter`);
    for (const id of n.citations) if (!sourceIds.has(id)) errors.push(`${path}: cites [@${id}], which is not in sources.json`);
  }

  // Questions
  for (const e of pool.errors) errors.push(`pool.jsonl line ${e.line}: ${e.message}`);
  const questions = [], qids = new Set();
  for (const q of pool.records) {
    const errs = validate(schemas.question, q);
    if (!errs.length) {
      errs.push(...checkQuestion(q, index));
      const a = anchorError(q.source);
      if (a) errs.push(`source: ${a}`);
      for (const id of q.sources ?? []) if (!sourceIds.has(id)) errs.push(`source "${id}" is not in sources.json`);
    }
    if (qids.has(q.id)) errs.push('duplicate id');
    qids.add(q.id);
    if (errs.length) errors.push(...errs.map(e => `question ${q.id ?? '?'}: ${e}`));
    else questions.push(q);
  }

  // Events
  for (const e of log.errors) errors.push(`attempts.jsonl line ${e.line}: ${e.message}`);
  const events = [], eids = new Set(), attempts = new Set();
  for (const ev of log.records) {
    const errs = validate(schemas.event, ev);
    if (eids.has(ev.id)) errs.push('duplicate id');
    eids.add(ev.id);
    if (ev.type === 'attempt') attempts.add(ev.id);
    if (['attempt', 'flag', 'retire'].includes(ev.type) && !qids.has(ev.question_id)) errs.push(`unknown question "${ev.question_id}"`);
    if (ev.type === 'retire' && ev.replaced_by && !qids.has(ev.replaced_by)) errs.push(`replaced_by "${ev.replaced_by}" does not exist`);
    if (errs.length) errors.push(...errs.map(e => `event ${ev.id ?? '?'} (${ev.type}): ${e}`));
    if (!validate(schemas.event, ev).length) events.push(ev);
  }
  for (const ev of events) {
    if (ev.type === 'review' && !attempts.has(ev.attempt_id)) errors.push(`event ${ev.id} (review): unknown attempt "${ev.attempt_id}"`);
  }

  return { errors, warnings, questions, events, notes: info };
}

const asList = v => (Array.isArray(v) ? v : v ? [v] : []);
