// The learner's context, as Markdown files Claude reads and the Progress page shows. Pure.
// Rebuilt from the log on every change (derived/learner/): what has been studied, how ready each
// concept is, which ideas keep being missed, and which questions have already been asked.
import { dayOf } from './util.js';
import { MISS, rubricOf } from './grade.js';
import { conceptIndex } from './schema.js';

export const LEARNER_DIR = 'derived/learner';
export const LEARNER_INDEX = `${LEARNER_DIR}/INDEX.md`;
export const learnerPath = topic => `${LEARNER_DIR}/${topic}.md`;

export const LABEL_TEXT = { new: 'new', gap: 'gap', rusty: 'rusty', solid: 'solid', ready: 'interview-ready' };
const MAX_MISSED = 4, MAX_ASKED = 12;

const line = (s, n = 200) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const pct = x => `${Math.round(x * 100)}%`;
const promptOf = q => line(q.type === 'cloze' ? q.text : q.prompt);

/** @returns {Map<string, string>} path -> Markdown */
export function learnerFiles({ concepts, questions, attempts, events, state, stats, sources }) {
  const index = conceptIndex(concepts);
  const reviews = new Map();
  for (const e of events) if (e.type === 'review') reviews.set(e.attempt_id, e); // the latest one counts
  const byConcept = map => id => map.get(id) ?? map.set(id, []).get(id);
  const asked = byConcept(new Map()), pool = byConcept(new Map());
  const qById = new Map(questions.map(q => [q.id, q]));
  for (const a of attempts) for (const id of Object.keys(a.perConcept)) asked(id).push(a);
  for (const q of questions) if (!state.questions[q.id]?.retired) for (const c of new Set(q.concepts.map(x => index.resolve(x)))) if (c) pool(c).push(q);

  /** The points missed in one answer on a concept, as the ideas themselves. */
  const missedIn = (a, id) => {
    const q = qById.get(a.question_id), hit = new Set([...(a.hits ?? [])]);
    if (!q.key_points) return [`${promptOf(q)} (answer: ${line(q.type === 'mc' ? q.options[q.answer] : q.accept[0], 80)})`];
    const notes = new Map((reviews.get(a.id)?.missed_notes ?? []).map(n => [n.index, n.note]));
    return rubricOf(q).map((kp, i) => [kp, i]).filter(([kp, i]) => !hit.has(i) && index.resolve(kp.concept) === id)
      .map(([kp, i]) => line(kp.point) + (notes.has(i) ? ` (${line(notes.get(i))})` : ''));
  };

  const topics = [...new Set(concepts.map(c => c.topic))].sort();
  const files = new Map(), rows = [];
  for (const topic of topics) {
    const mine = concepts.filter(c => c.topic === topic);
    const last = mine.flatMap(c => asked(c.id)).map(a => a.day).sort().at(-1) ?? null;
    const counts = Object.entries(LABEL_TEXT).map(([k, text]) => [mine.filter(c => state.concepts[c.id].label === k).length, text]).filter(([n]) => n).map(([n, t]) => `${n} ${t}`).join(', ');
    const t = stats.topics[topic];
    rows.push(`| [${topic}](${topic}.md) | ${counts}${t.archived ? ' (archived)' : t.priority !== 'normal' ? ` (${t.priority} priority)` : ''} | ${last ?? 'never'} | ${[...new Set(mine.map(c => c.note.split('#')[0]))].join(', ')} |`);

    const sections = mine.map(c => {
      const s = state.concepts[c.id], as = asked(c.id);
      const missed = [...new Set(as.filter(a => a.perConcept[c.id] < MISS).reverse().flatMap(a => missedIn(a, c.id)))].slice(0, MAX_MISSED);
      const unasked = pool(c.id).filter(q => !state.questions[q.id]?.attempts).length;
      const lines = [`## ${line(c.title)}`, '',
        `- Concept \`${c.id}\`, ${LABEL_TEXT[s.label]}${s.archived ? ', archived' : ''}${s.recall != null ? `. Predicted recall ${pct(s.recall)}, average of the last 3 answers ${pct(s.recent_score)}, last asked ${dayOf(s.last_review)}` : ''}.`,
        `- Note: ${c.note}. Sources: ${(c.sources ?? []).join(', ') || 'none'}. Related: ${c.related.join(', ') || 'none'}.`];
      lines.push(`- ${unasked} question${unasked === 1 ? '' : 's'} written and not asked yet.`);
      if (missed.length) lines.push('', 'Has missed:', '', ...missed.map(m => `- ${m}`));
      if (as.length) lines.push('', 'Already asked, newest first:', '', ...as.slice().reverse().slice(0, MAX_ASKED).map(a => `- ${a.day}, ${a.type}, ${pct(a.perConcept[c.id])}: ${promptOf(qById.get(a.question_id))}`));
      return lines.join('\n');
    });
    files.set(learnerPath(topic), `# ${topic}\n\n${counts}. Last studied: ${last ?? 'never'}.\n\n${sections.join('\n\n')}\n`);
  }

  const n = k => Object.values(state.concepts).filter(s => s.label === k && !s.archived).length;
  files.set(LEARNER_INDEX, `# Where the learner is

As of ${stats.today}: ${stats.totals.attempts} answers so far, last studied ${attempts.at(-1)?.day ?? 'never'}. ${concepts.length} concepts:
${n('ready')} interview-ready, ${n('solid')} solid, ${n('rusty')} rusty, ${n('gap')} with an open gap, ${n('new')} new.

- **new**: never asked. **gap**: missed and not worked through yet. **rusty**: missed last time, or probably fading.
- **solid**: remembered. **interview-ready**: a good written answer in the last 30 days.

## Where to look

- One topic in detail (what was asked, what keeps being missed): \`${LEARNER_DIR}/<topic>.md\`, listed below.
- What the learner is studying from: the note files listed below, then \`sources/<id>/\` for the originals.
- Start here, open only the topics the task is about.

## Topics

| Topic | Concepts | Last studied | Notes |
| --- | --- | --- | --- |
${rows.join('\n')}

## Sources

${sources.map(s => `- \`${s.id}\`: ${line(s.title, 120)} (${s.kind}; ${[...new Set(concepts.filter(c => c.sources?.includes(s.id)).map(c => c.topic))].join(', ') || 'not ingested yet'})`).join('\n') || '(none yet)'}
`);
  return files;
}
