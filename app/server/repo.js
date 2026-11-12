// The only module that touches the knowledge base folder. Every path is relative to the root and
// is checked to stay inside it. Writes are serialised through one lock and are atomic (write to a
// temp file, then rename) except appends, which only ever add whole lines.
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';

export const PATHS = {
  config: 'config.json',
  concepts: 'concepts.json',
  sources: 'sources.json',
  focus: 'focus.json',
  pool: 'questions/pool.jsonl',
  log: 'log/attempts.jsonl',
  jobs: 'log/jobs.jsonl',
  notes: 'notes',
  sourceDir: 'sources',
  drafts: 'drafts',
  derived: 'derived',
  uploads: 'derived/uploads',
};

export class Repo {
  /** @param {string} root  absolute path of the kb/ folder */
  constructor(root, { onWrite } = {}) {
    this.root = path.resolve(root);
    this.onWrite = onWrite ?? (() => {});
    this._tail = Promise.resolve();
    this._held = new AsyncLocalStorage();
  }

  /** Absolute path for a root-relative path. Throws if it escapes the root. */
  abs(rel) {
    if (typeof rel !== 'string' || !rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) {
      throw new Error(`Invalid path: ${rel}`);
    }
    const p = path.resolve(this.root, rel);
    if (p !== this.root && !p.startsWith(this.root + path.sep)) throw new Error(`Path escapes the knowledge base: ${rel}`);
    return p;
  }

  rel(abs) { return path.relative(this.root, abs).split(path.sep).join('/'); }

  // ------------------------------------------------------------------ reads

  async exists(rel) {
    try { await fs.access(this.abs(rel)); return true; } catch { return false; }
  }

  async stat(rel) {
    try { return await fs.stat(this.abs(rel)); } catch { return null; }
  }

  readText(rel) { return fs.readFile(this.abs(rel), 'utf8'); }
  readBytes(rel) { return fs.readFile(this.abs(rel)); }
  stream(rel) { return createReadStream(this.abs(rel)); }

  async readJSON(rel, fallback) {
    let text;
    try { text = await this.readText(rel); }
    catch (e) { if (e.code === 'ENOENT' && fallback !== undefined) return structuredClone(fallback); throw e; }
    try { return JSON.parse(text); }
    catch (e) { throw new Error(`${rel} is not valid JSON: ${e.message}`); }
  }

  /** { records, errors: [{ line, message }] }. A missing file is empty. */
  async readJSONL(rel) {
    let text;
    try { text = await this.readText(rel); }
    catch (e) { if (e.code === 'ENOENT') return { records: [], errors: [] }; throw e; }
    const records = [], errors = [];
    text.split('\n').forEach((line, i) => {
      if (!line.trim()) return;
      try { records.push(JSON.parse(line)); }
      catch (e) { errors.push({ line: i + 1, message: e.message }); }
    });
    return { records, errors };
  }

  /** Root-relative paths of files under a directory, recursively, sorted. */
  async walk(relDir, { ext } = {}) {
    const out = [];
    const visit = async dir => {
      let entries;
      try { entries = await fs.readdir(dir, { withFileTypes: true }); }
      catch (e) { if (e.code === 'ENOENT') return; throw e; }
      for (const e of entries) {
        if (e.name.startsWith('.')) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) await visit(p);
        else if (e.isFile() && (!ext || ext.some(x => e.name.endsWith(x)))) out.push(this.rel(p));
      }
    };
    await visit(this.abs(relDir));
    return out.sort();
  }

  // ------------------------------------------------------------------ writes

  /**
   * Run fn while holding the write lock. Re-entrant: nested calls in the same async context run
   * straight away. Use it to make several writes one unit.
   */
  transaction(fn) {
    if (this._held.getStore()) return fn();
    const run = this._tail.then(() => this._held.run(true, fn));
    this._tail = run.catch(() => {});
    return run;
  }

  /** Append records as JSON lines. Never rewrites existing content. */
  appendJSONL(rel, records) {
    if (!records.length) return Promise.resolve();
    return this.transaction(async () => {
      const p = this.abs(rel);
      await fs.mkdir(path.dirname(p), { recursive: true });
      let prefix = '';
      const st = await this.stat(rel);
      if (st && st.size > 0) {
        const fh = await fs.open(p, 'r');
        try {
          const b = Buffer.alloc(1);
          await fh.read(b, 0, 1, st.size - 1);
          if (b[0] !== 0x0a) prefix = '\n';
        } finally { await fh.close(); }
      }
      await fs.appendFile(p, prefix + records.map(r => JSON.stringify(r) + '\n').join(''), 'utf8');
      this.onWrite([rel]);
    });
  }

  writeText(rel, text) { return this._atomic(rel, text); }

  writeBytes(rel, bytes) { return this._atomic(rel, bytes); }

  /** JSON with 2-space indent, or a custom serialiser. */
  writeJSON(rel, value, serialise = v => JSON.stringify(v, null, 2) + '\n') {
    return this._atomic(rel, serialise(value));
  }

  remove(rel) {
    return this.transaction(async () => {
      await fs.rm(this.abs(rel), { recursive: true, force: true });
      this.onWrite([rel]);
    });
  }

  mkdir(rel) { return fs.mkdir(this.abs(rel), { recursive: true }); }

  _atomic(rel, data) {
    return this.transaction(async () => {
      const p = this.abs(rel);
      await fs.mkdir(path.dirname(p), { recursive: true });
      const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
      await fs.writeFile(tmp, data);
      await fs.rename(tmp, p);
      this.onWrite([rel]);
    });
  }

  /** Cheap change detector: size and mtime of each file. */
  async signature(rels) {
    const parts = await Promise.all(rels.map(async r => {
      const st = await this.stat(r);
      return st ? `${r}:${st.size}:${st.mtimeMs}` : `${r}:-`;
    }));
    return parts.join('|');
  }
}
