// When each concept entered the knowledge base. Pure.
//
// concepts.json has no dates, but sources.json records every approved ingest with the concepts
// it added (`ingests[].concepts`) and when. Hand-written concepts fall back to the earliest
// `created` date of a question on them.
import { conceptIndex } from './schema.js';

/**
 * @param {Array} concepts   concepts.json .concepts
 * @param {Array} sources    sources.json .sources
 * @param {Array} questions  pool questions
 * @returns {Map<string, {ts: string, sources: string[]}>}  canonical concept id -> when it was
 *   added, and the source(s) of that ingest. Concepts with no record are absent (treat as oldest).
 */
export function conceptAdded(concepts, sources = [], questions = []) {
  const index = conceptIndex(concepts);
  const out = new Map();
  const offer = (cid, ts, from) => {
    const id = index.resolve(cid);
    if (!id || !ts || Number.isNaN(Date.parse(ts))) return;
    const cur = out.get(id);
    if (!cur || Date.parse(ts) < Date.parse(cur.ts)) out.set(id, { ts, sources: [...from] });
    else if (Date.parse(ts) === Date.parse(cur.ts)) for (const s of from) if (!cur.sources.includes(s)) cur.sources.push(s);
  };
  for (const s of sources) {
    for (const ing of s.ingests ?? []) {
      for (const cid of ing.concepts ?? []) offer(cid, ing.ts, [s.id, ...(ing.with ?? [])]);
    }
  }
  // Questions only fill in concepts no ingest recorded (hand-written, or older than ingest records).
  const fromIngest = new Set(out.keys());
  for (const q of questions) {
    if (!q.created) continue;
    const ts = q.created.length === 10 ? `${q.created}T00:00:00` : q.created;
    for (const cid of q.concepts ?? []) {
      const id = index.resolve(cid);
      if (id && !fromIngest.has(id)) offer(id, ts, q.sources ?? []);
    }
  }
  return out;
}
