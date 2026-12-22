// One note, with its concepts and sources.
import { escapeHtml as h } from './common.js';
import { api } from './api.js';
import { renderMarkdown } from '/core/markdown.js';

async function render(app, path) {
  const [{ text }, kb] = await Promise.all([api.note(path), api.kb()]);
  const { meta, html } = renderMarkdown(text);
  const ids = Array.isArray(meta.concepts) ? meta.concepts : [];
  const srcIds = Array.isArray(meta.sources) ? meta.sources : [];
  const byId = new Map(kb.concepts.map(c => [c.id, c]));
  const sources = new Map(kb.sources.map(s => [s.id, s]));
  document.title = `${meta.topic ?? path} note`;
  app.innerHTML = `
    <p class="small muted"><code>${h(path)}</code>${meta.topic ? ` · <a href="quiz.html?scope=${encodeURIComponent('topic:' + meta.topic)}">quiz this topic</a>` : ''}</p>
    ${ids.length ? `<div class="concept-links small">${ids.map(id => `<a class="chip" href="quiz.html?scope=${encodeURIComponent('concept:' + id)}" title="Quiz this concept and its neighbours">${h(byId.get(id)?.title ?? id)}</a>`).join('')}</div>` : ''}
    ${srcIds.length ? `<p class="small muted" style="margin-top:8px">Sources: ${srcIds.map(id => `<a href="library.html?source=${encodeURIComponent(id)}">${h(sources.get(id)?.title ?? id)}</a>${sources.get(id) ? ` <span class="chip">${h(sources.get(id).trust)}</span>` : ''}`).join(' · ')}</p>` : ''}
    <article class="card note prose" style="margin-top:12px">${html}</article>`;
}

export async function mount(app, { onKbChange }) {
  const path = new URLSearchParams(location.search).get('path') ?? '';
  await render(app, path);
  onKbChange(d => { if (d.paths.includes(path)) render(app, path); });
}
