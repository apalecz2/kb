// Turns a typed request ("git interview prep, 10 questions") into a quiz the learner can check and
// change before it starts. Claude picks from what exists; code checks every id it returns.
import { LEARNER_INDEX, LABEL_TEXT, LEARNER_DIR, learnerFiles } from '../../core/learner.js';
import { MIXES, TYPES, STYLES } from '../../core/select.js';
import { loadPrompt } from '../store.js';

export const COMPOSE_OUT = {
  type: 'object', required: ['title', 'concepts', 'sources', 'style', 'types', 'size', 'mix', 'reason'],
  properties: {
    title: { type: 'string' }, concepts: { type: 'array', items: { type: 'string' } }, sources: { type: 'array', items: { type: 'string' } },
    style: { type: 'string', enum: STYLES }, types: { type: 'array', items: { type: 'string', enum: TYPES } },
    size: { type: 'integer' }, mix: { type: 'string', enum: MIXES }, reason: { type: 'string' },
  },
};

/** params: { request } */
export async function compose(ctx, { store, claude }) {
  const snap = await store.snapshot();
  const files = learnerFiles(snap);
  await store.derivedReady();
  const list = snap.concepts.map(c => {
    const s = snap.state.concepts[c.id];
    return `- \`${c.id}\` ${c.title} (${c.topic}; ${LABEL_TEXT[s.label]}${s.archived ? ', archived' : ''}; ${(c.sources ?? []).join(', ') || 'no source'})`;
  });
  const fields = { REQUEST: ctx.params.request, INDEX: files.get(LEARNER_INDEX), CONCEPTS: list.join('\n') || '(none yet)', SIZE: String(snap.config.session_size) };
  const prompt = (await loadPrompt('compose')).replace(/\{\{(\w+)\}\}/g, (_, k) => fields[k]);
  ctx.progress('Choosing what to quiz');
  const allowed = [`Read(./${LEARNER_DIR}/**)`, `Grep(./${LEARNER_DIR}/**)`];
  const out = await claude({ prompt, schema: COMPOSE_OUT, cwd: store.repo.root, tools: ['Read', 'Grep'], allowed, files: [...files.keys()], model: snap.config.review?.model ?? null, signal: ctx.signal, onProgress: p => ctx.log(p.text) });
  ctx.cost(out.cost_usd, out.tokens);
  const p = out.payload;
  const concepts = [...new Set((p.concepts ?? []).map(c => snap.index.resolve(c)).filter(Boolean))];
  const known = new Set(snap.sources.map(s => s.id));
  // An empty list from Claude means "no preference", which filters say by leaving the field out.
  const sources = (p.sources ?? []).filter(id => known.has(id)), types = (p.types ?? []).filter(t => TYPES.includes(t));
  const quiz = {
    title: String(p.title ?? '').trim().slice(0, 80) || 'Quiz', reason: String(p.reason ?? '').trim().slice(0, 300),
    size: Number.isInteger(p.size) ? Math.min(50, Math.max(1, p.size)) : snap.config.session_size,
    mix: MIXES.includes(p.mix) ? p.mix : 'balanced',
    filters: { concepts, style: STYLES.includes(p.style) ? p.style : 'interview', ...(sources.length ? { sources } : {}), ...(types.length ? { types } : {}) },
  };
  return { summary: `Planned "${quiz.title}": ${concepts.length} concepts`, result: quiz };
}
