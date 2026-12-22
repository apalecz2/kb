// Loads the knowledge base, validates it and replays the log into a snapshot. The snapshot is
// cached until a file changes (checked by size and mtime on every call, so edits made in a
// Claude Code session show up too). Also the validated write path for everything the server
// appends or rewrites: nothing reaches the folder without passing the schemas first.
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { validate } from '../core/schema.js';
import { conceptIndex } from '../core/schema.js';
import { validateKB } from '../core/validate.js';
import { replay } from '../core/replay.js';
import { supplyByTopic } from '../core/select.js';
import { isoLocal } from '../core/util.js';
import { learnerFiles } from '../core/learner.js';
import { EMPTY_FOCUS } from '../core/focus.js';
import { PATHS } from './repo.js';

export const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCHEMA_NAMES = ['config', 'concepts', 'question', 'event', 'sources', 'focus'];
const EMPTY_SOURCES = { v: 1, sources: [] };
const REPLAY_TTL_MS = 30_000; // due/recall depend on the clock, so replay at least this often

let schemaCache = null;
export async function loadSchemas() {
  if (schemaCache) return schemaCache;
  const out = {};
  for (const n of SCHEMA_NAMES) out[n] = JSON.parse(await fs.readFile(path.join(APP_DIR, 'schemas', `${n}.schema.json`), 'utf8'));
  return (schemaCache = out);
}

export async function loadPrompt(name) {
  return fs.readFile(path.join(APP_DIR, 'prompts', `${name}.md`), 'utf8');
}

/** concepts.json with one concept per line: readable and diff-friendly. */
export function formatConcepts(doc) {
  const lines = doc.concepts.map(c => '    ' + JSON.stringify(c));
  return `{\n  "v": 1,\n  "concepts": [\n${lines.join(',\n')}\n  ]\n}\n`;
}

export class Store {
  constructor(repo) {
    this.repo = repo;
    this._files = null;      // { signature, files }
    this._snap = null;       // { signature, at, snapshot }
    this._derivedSig = null;
  }

  async _signature() {
    const notes = await this.repo.walk(PATHS.notes, { ext: ['.md'] });
    return this.repo.signature([PATHS.config, PATHS.concepts, PATHS.sources, PATHS.focus, PATHS.pool, PATHS.log, ...notes]);
  }

  /** Raw file contents, re-read only when something changed. */
  async files() {
    const signature = await this._signature();
    if (this._files?.signature === signature) return this._files.files;
    const r = this.repo;
    const notePaths = await r.walk(PATHS.notes, { ext: ['.md'] });
    const notes = new Map(await Promise.all(notePaths.map(async p => [p, await r.readText(p)])));
    const sourcesDoc = await r.readJSON(PATHS.sources, EMPTY_SOURCES);
    const sourceFiles = new Set();
    for (const s of sourcesDoc.sources ?? []) {
      for (const f of [...(s.files ?? []), s.text].filter(x => typeof x === 'string')) {
        try { if (await r.exists(f)) sourceFiles.add(f); } catch { /* invalid path: reported by validation */ }
      }
    }
    const files = {
      schemas: await loadSchemas(),
      config: await r.readJSON(PATHS.config),
      conceptsDoc: await r.readJSON(PATHS.concepts, { v: 1, concepts: [] }),
      sourcesDoc,
      focusDoc: await r.readJSON(PATHS.focus, EMPTY_FOCUS),
      pool: await r.readJSONL(PATHS.pool),
      log: await r.readJSONL(PATHS.log),
      notes,
      sourceFiles,
    };
    this._files = { signature, files };
    return files;
  }

  /**
   * Everything the pages and tasks need, validated and replayed.
   * @returns {Promise<object>} { config, concepts, index, sources, questions, qById, events, notes,
   *   errors, warnings, state, stats, attempts, supply, signature, generated }
   */
  async snapshot({ now = new Date(), fresh = false } = {}) {
    const files = await this.files();
    const signature = this._files.signature;
    if (!fresh && this._snap?.signature === signature && now - this._snap.at < REPLAY_TTL_MS) return this._snap.snapshot;

    const v = validateKB(files);
    const concepts = files.conceptsDoc.concepts ?? [];
    const result = replay({ config: files.config, concepts, questions: v.questions, events: v.events, now, focus: files.focusDoc, sources: files.sourcesDoc.sources ?? [] });
    const snapshot = {
      config: files.config,
      concepts,
      index: conceptIndex(concepts),
      sources: files.sourcesDoc.sources ?? [],
      focus: files.focusDoc,
      questions: v.questions,
      qById: new Map(v.questions.map(q => [q.id, q])),
      events: v.events,
      rawPool: files.pool.records,
      notes: v.notes,
      noteText: files.notes,
      errors: [...v.errors, ...result.issues],
      warnings: v.warnings,
      ...result,
      supply: supplyByTopic({ concepts, questions: v.questions, state: result.state, config: files.config, now, focus: files.focusDoc }),
      signature,
      generated: isoLocal(now),
    };
    this._snap = { signature, at: now.getTime(), snapshot };
    const derivedSig = `${signature}|${result.stats.today}`; // readiness also moves with the date
    if (this._derivedSig !== derivedSig) {
      this._derivedSig = derivedSig;
      // Copies for Claude (derived/learner/) and other tools; the server never reads them back.
      // One batch after another, so an older one can never land last.
      this._derived = Promise.resolve(this._derived).then(() => Promise.all([
        ...[...learnerFiles(snapshot)].map(([p, text]) => this.repo.writeText(p, text)),
        this.repo.writeJSON(`${PATHS.derived}/state.json`, result.state),
        this.repo.writeJSON(`${PATHS.derived}/stats.json`, result.stats),
      ])).catch(e => console.error(`could not write derived/: ${e.message}`));
    }
    return snapshot;
  }

  /** Resolves once derived/ matches the latest snapshot. Await it before a task that reads those files. */
  async derivedReady() { await this._derived; }

  invalidate() { this._snap = null; }

  // ------------------------------------------------------------------ validated writes

  /** Fill v/id/ts, validate against the event schema, append. Throws on any invalid event. */
  async appendEvents(partials) {
    const { event } = await loadSchemas();
    const full = partials.map(e => ({ v: 1, id: randomUUID(), ts: isoLocal(), ...e }));
    for (const e of full) {
      const errs = validate(event, e);
      if (errs.length) throw new Error(`Refusing to write invalid ${e.type} event: ${errs.join('; ')}`);
    }
    await this.repo.appendJSONL(PATHS.log, full);
    this.invalidate();
    return full;
  }

  async appendQuestions(questions) {
    const { question } = await loadSchemas();
    for (const q of questions) {
      const errs = validate(question, q);
      if (errs.length) throw new Error(`Refusing to write invalid question ${q.id}: ${errs.join('; ')}`);
    }
    await this.repo.appendJSONL(PATHS.pool, questions);
    this.invalidate();
  }

  async writeConcepts(doc) {
    const { concepts } = await loadSchemas();
    const errs = validate(concepts, doc);
    if (errs.length) throw new Error(`Refusing to write invalid concepts.json: ${errs.slice(0, 5).join('; ')}`);
    await this.repo.writeJSON(PATHS.concepts, doc, formatConcepts);
    this.invalidate();
  }

  async writeSources(doc) {
    const { sources } = await loadSchemas();
    const errs = validate(sources, doc);
    if (errs.length) throw new Error(`Refusing to write invalid sources.json: ${errs.slice(0, 5).join('; ')}`);
    await this.repo.writeJSON(PATHS.sources, doc);
    this.invalidate();
  }

  async writeConfig(config) {
    const schemas = await loadSchemas();
    const errs = validate(schemas.config, config);
    if (errs.length) throw new Error(`Invalid config: ${errs.slice(0, 5).join('; ')}`);
    await this.repo.writeJSON(PATHS.config, config);
    this.invalidate();
  }

  /** Read-modify-write focus.json under the lock. */
  updateFocus(fn) {
    return this.repo.transaction(async () => {
      const doc = await this.repo.readJSON(PATHS.focus, EMPTY_FOCUS);
      const out = (await fn(doc)) ?? doc;
      const { focus } = await loadSchemas();
      const errs = validate(focus, out);
      if (errs.length) throw new Error(`Refusing to write invalid focus.json: ${errs.join('; ')}`);
      await this.repo.writeJSON(PATHS.focus, out);
      this.invalidate();
      return out;
    });
  }

  /** Read-modify-write sources.json under the lock. */
  updateSources(fn) {
    return this.repo.transaction(async () => {
      const doc = await this.repo.readJSON(PATHS.sources, EMPTY_SOURCES);
      const out = (await fn(doc)) ?? doc;
      await this.writeSources(out);
      return out;
    });
  }
}
