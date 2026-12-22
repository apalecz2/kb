// Ingest drafts: Claude's proposed notes and concepts for one source, held in drafts/<id>.json
// until the learner approves or discards them. A draft is merged into the knowledge base and
// validated as a whole, both when it is made and again at approval (the KB may have changed).
import { validateKB } from '../core/validate.js';
import { conceptIndex } from '../core/schema.js';
import { noteInfo, formatFrontmatter, citations, sectionOf } from '../core/markdown.js';
import { isoLocal } from '../core/util.js';
import { topicErrors, topicWarnings, newTopicErrors } from '../core/topics.js';
import { PATHS } from './repo.js';

export const NOTE_PATH = /^notes\/[a-z0-9][a-z0-9-]*(\/[a-z0-9][a-z0-9-]*)*\.md$/;
export const draftPath = id => `${PATHS.drafts}/${id}.json`;

const union = (...lists) => [...new Set(lists.flat().filter(Boolean))];
const asList = v => (Array.isArray(v) ? v : v ? [v] : []);

/** Does a note path belong to a topic? notes/<topic>.md or notes/<topic>/<sub>.md */
export function noteFitsTopic(path, topic) {
  return path === `notes/${topic}.md` || new RegExp(`^notes/${topic.replace(/[/-]/g, '\\$&')}/[a-z0-9][a-z0-9-]*\\.md$`).test(path);
}

/**
 * Merge Claude's output into copies of the KB files and validate the result.
 * @param {object} files    Store.files() result (the KB as it is now)
 * @param {object[]} sources  sources.json entries this ingest covers (one or more)
 * @param {object} output   { notes: [{path, topic, body}], concepts: [...], summary, remaining }
 * @param {object} [opts]   { exclude: concept ids to leave out, topic: the topic the learner chose, if any }
 * @returns {{ notes, concepts, conceptsDoc, noteTexts, topics, errors, warnings }}
 */
export function mergeDraft(files, sources, output, { exclude = [], topic = null } = {}) {
  sources = asList(sources);
  const errors = [], warnings = [];
  const drop = new Set(exclude);
  const selected = new Set(sources.map(s => s.id));
  const known = new Set((files.sourcesDoc.sources ?? []).map(s => s.id));
  const doc = structuredClone(files.conceptsDoc);
  doc.concepts ??= [];
  const index = conceptIndex(doc.concepts);
  const notes = new Map(files.notes);
  const outConcepts = (output.concepts ?? []).filter(c => c && !drop.has(c.id));
  const outNotes = (output.notes ?? []).filter(n => n && typeof n.path === 'string');

  // Topics already in use are kept as they are, even if older than the topic rules.
  const existingTopics = [...new Set([...(files.conceptsDoc.concepts ?? []).map(c => c.topic),
    ...[...files.notes.values()].map(t => noteInfo(t).meta.topic).filter(Boolean)])];

  // Note bodies first: which sources a concept draws on is read from its section's citations.
  const bodies = new Map();
  for (const n of outNotes) {
    if (!NOTE_PATH.test(n.path)) { errors.push(`note path ${n.path} is not notes/<topic>/<name>.md in lowercase`); continue; }
    const tErr = existingTopics.includes(n.topic) ? [] : topicErrors(n.topic);
    errors.push(...tErr.map(e => `note ${n.path}: ${e}`)); // reported once; the note stays in so its concepts don't cascade
    if (topic && n.topic !== topic) errors.push(`note ${n.path} is in topic ${n.topic}, but the learner chose ${topic}`);
    if (!noteFitsTopic(n.path, n.topic)) errors.push(`note ${n.path} does not belong to topic ${n.topic}`);
    const body = String(n.body ?? '').replace(/^---\n[\s\S]*?\n---\n?/, '').trim();
    if (!/^# /.test(body)) errors.push(`note ${n.path} must start with a "# Title" heading`);
    bodies.set(n.path, { ...n, body });
  }
  const textOf = path => bodies.get(path)?.body ?? files.notes.get(path) ?? '';
  /** Selected sources cited in a concept's section; falls back to its whole note. */
  const citedFor = (ref, { fallback }) => {
    const [path, anchor] = String(ref ?? '').split('#');
    const inSection = citations(sectionOf(textOf(path), anchor)).filter(id => selected.has(id));
    if (inSection.length || !fallback) return inSection;
    const inNote = citations(textOf(path)).filter(id => selected.has(id));
    return inNote.length ? inNote : [...selected];
  };

  // Concepts: new ones are added; existing ones only gain related links and newly cited sources.
  const concepts = [];
  const seenNew = new Set();
  for (const c of outConcepts) {
    const related = union(asList(c.related)).filter(r => r !== c.id && !drop.has(r));
    const existingId = index.resolve(c.id);
    if (existingId) {
      const ex = doc.concepts.find(x => x.id === existingId);
      const addRelated = related.filter(r => r !== existingId && !ex.related.includes(r));
      const addSources = bodies.has(ex.note.split('#')[0]) ? citedFor(ex.note, { fallback: false }).filter(id => !(ex.sources ?? []).includes(id)) : [];
      if (!addRelated.length && !addSources.length) continue;
      ex.related = union(ex.related, addRelated);
      if (addSources.length) ex.sources = union(ex.sources ?? [], addSources);
      concepts.push({ ...ex, status: 'merge', added_related: addRelated, added_sources: addSources });
      continue;
    }
    if (seenNew.has(c.id)) { errors.push(`concept ${c.id} appears twice`); continue; }
    seenNew.add(c.id);
    const nc = { id: c.id, title: String(c.title ?? '').trim(), topic: c.topic, related, note: c.note, sources: citedFor(c.note, { fallback: true }) };
    doc.concepts.push(nc);
    concepts.push({ ...nc, status: 'new' });
  }

  // Notes: write frontmatter from the merged concepts, keeping what an existing note already had.
  const draftNotes = [];
  for (const n of bodies.values()) {
    const before = files.notes.get(n.path);
    const oldInfo = before ? noteInfo(before) : null;
    const meta = { ...(oldInfo?.meta ?? {}) };
    meta.topic = n.topic;
    meta.concepts = union(asList(meta.concepts), doc.concepts.filter(c => c.note?.split('#')[0] === n.path).map(c => c.id));
    const cited = citations(n.body).filter(id => known.has(id));
    meta.sources = union(asList(meta.sources), cited.length ? cited : [...selected]);
    const ordered = { topic: meta.topic, concepts: meta.concepts, sources: meta.sources };
    for (const [k, v] of Object.entries(meta)) if (!(k in ordered)) ordered[k] = v;
    const content = `${formatFrontmatter(ordered)}\n${n.body}\n`;
    if (!cited.some(id => selected.has(id))) warnings.push(`${n.path} cites none of the sources being ingested`);
    if (oldInfo) {
      const kept = new Set(noteInfo(content).anchors);
      const lost = [...oldInfo.anchors].filter(a => !kept.has(a));
      const now = new Set(n.body.split('\n').map(l => l.trim()));
      const gone = before.replace(/^---\n[\s\S]*?\n---\n?/, '').split('\n').filter(l => l.trim() && !now.has(l.trim())).length;
      if (gone) warnings.push(`${n.path} changes or drops ${gone} line${gone === 1 ? '' : 's'} already in it`);
      if (lost.length) warnings.push(`${n.path} drops existing heading${lost.length > 1 ? 's' : ''} #${lost.join(', #')}`);
    }
    notes.set(n.path, content);
    draftNotes.push({ path: n.path, topic: n.topic, status: before ? 'update' : 'new', content, previous: before ?? null });
  }
  if (sources.length > 1) {
    const allCited = new Set([...bodies.values()].flatMap(n => citations(n.body)));
    for (const s of sources) if (!allCited.has(s.id)) warnings.push(`nothing from ${s.id} made it into the notes (it is never cited)`);
  }

  // Topics the draft writes to: existing or new, and soft checks on the new ones.
  const topics = [...new Set(draftNotes.map(n => n.topic))].sort().map(t => ({
    topic: t, status: existingTopics.includes(t) ? 'existing' : 'new',
    notes: draftNotes.filter(n => n.topic === t).length,
    new_concepts: concepts.filter(c => c.status === 'new' && c.topic === t).length,
  }));
  for (const t of topics) {
    if (t.status !== 'new') continue;
    if (!topic) errors.push(...newTopicErrors(t.topic, existingTopics)); // Claude chose it: hold it to the rules
    warnings.push(...topicWarnings(t.topic, existingTopics, [...known]));
    if (t.new_concepts === 1 && topics.length > 1) warnings.push(`new topic ${t.topic} holds a single concept; it may belong in a broader topic`);
  }

  for (const c of concepts) {
    if (c.status !== 'new') continue;
    const notePath = c.note?.split('#')[0];
    const note = draftNotes.find(n => n.path === notePath);
    if (note && note.topic !== c.topic) errors.push(`concept ${c.id} has topic ${c.topic} but its note ${notePath} is ${note.topic}`);
    if (!note && !files.notes.has(notePath)) errors.push(`concept ${c.id} points at ${notePath}, which is neither in this draft nor an existing note`);
  }
  if (!concepts.some(c => c.status === 'new') && !draftNotes.length) errors.push('the draft adds no notes and no concepts');

  // Whole-KB validation, before and after: report only problems this draft introduces.
  const before = validateKB(files);
  const was = new Set(before.errors), wasWarn = new Set(before.warnings);
  const after = validateKB({ ...files, conceptsDoc: doc, notes });
  errors.push(...after.errors.filter(e => !was.has(e)));
  warnings.push(...after.warnings.filter(w => !wasWarn.has(w)));
  return { notes: draftNotes, concepts, conceptsDoc: doc, noteTexts: notes, topics, errors, warnings };
}

/** The sources a draft covers (older drafts have only source_id). */
export const draftSourceIds = d => d.source_ids ?? [d.source_id];

/** The learner-facing view of a draft: no raw output, notes with content. */
export function publicDraft(d) {
  const { output, ...rest } = d;
  return rest;
}

/**
 * Write an approved draft into the KB. Re-merges against the KB as it is now and refuses if that
 * produces errors. Returns { draft, newConcepts, topics }.
 */
export async function approveDraft(store, id, { exclude = [] } = {}) {
  return store.repo.transaction(async () => {
    const d = await store.repo.readJSON(draftPath(id));
    if (d.status !== 'pending') throw Object.assign(new Error(`Draft is ${d.status}`), { status: 409 });
    const files = await store.files();
    const ids = draftSourceIds(d);
    const sources = ids.map(id => (files.sourcesDoc.sources ?? []).find(s => s.id === id));
    if (sources.some(x => !x)) throw new Error(`Source ${ids[sources.indexOf(undefined)]} no longer exists`);
    const m = mergeDraft(files, sources, d.output, { exclude, topic: d.topic_mode === 'auto' ? null : d.topic });
    if (m.errors.length) throw Object.assign(new Error(`The draft no longer fits the knowledge base: ${m.errors.slice(0, 5).join('; ')}`), { details: m.errors });
    for (const n of m.notes) await store.repo.writeText(n.path, n.content);
    await store.writeConcepts(m.conceptsDoc);
    const newConcepts = m.concepts.filter(c => c.status === 'new').map(c => c.id);
    // Record the ingest on every source it covered, with the concepts that cite each one.
    await store.updateSources(doc => {
      for (const [i, id] of ids.entries()) {
        const s = doc.sources.find(x => x.id === id);
        const myNotes = m.notes.filter(n => citations(n.content).includes(id));
        const myTopics = [...new Set(myNotes.map(n => n.topic))];
        const mine = newConcepts.filter(cid => m.conceptsDoc.concepts.find(c => c.id === cid)?.sources?.includes(id));
        s.ingests = [...(s.ingests ?? []), {
          draft_id: d.id, ts: isoLocal(), topic: myTopics[0] ?? d.topic ?? m.topics[0]?.topic ?? 'unknown',
          ...(myTopics.length > 1 ? { topics: myTopics } : {}), focus: d.focus ?? null, part: i === 0 ? d.part ?? null : null,
          concepts: mine, notes: myNotes.map(n => n.path),
          ...(ids.length > 1 ? { with: ids.filter(x => x !== id) } : {}),
        }];
      }
      return doc;
    });
    d.status = 'approved';
    d.approved = isoLocal();
    d.excluded = exclude;
    await store.repo.writeJSON(draftPath(id), d);
    store.invalidate();
    const topics = [...new Set(m.concepts.filter(c => c.status === 'new').map(c => c.topic))];
    return { draft: d, newConcepts, topics };
  });
}

export async function setDraftStatus(store, id, status) {
  return store.repo.transaction(async () => {
    const d = await store.repo.readJSON(draftPath(id));
    if (d.status !== 'pending') throw Object.assign(new Error(`Draft is ${d.status}`), { status: 409 });
    d.status = status;
    d.closed = isoLocal();
    await store.repo.writeJSON(draftPath(id), d);
    return d;
  });
}

export async function listDrafts(store) {
  const out = [];
  for (const p of await store.repo.walk(PATHS.drafts, { ext: ['.json'] })) {
    try {
      const d = await store.repo.readJSON(p);
      out.push({
        id: d.id, source_id: d.source_id, source_ids: draftSourceIds(d), topic: d.topic, topics: (d.topics ?? []).map(t => t.topic), topic_mode: d.topic_mode ?? 'given', focus: d.focus, part: d.part ?? null, status: d.status, created: d.created,
        summary: d.summary, errors: d.errors?.length ?? 0, warnings: d.warnings?.length ?? 0,
        new_concepts: (d.concepts ?? []).filter(c => c.status === 'new').length, notes: (d.notes ?? []).length, revision_of: d.revision_of ?? null,
      });
    } catch { /* unreadable draft: skip */ }
  }
  return out.sort((a, b) => (b.created ?? '').localeCompare(a.created ?? ''));
}
