// One note, with its concepts and sources.
import { pageHead, backLink, topicName, topicArea, escapeHtml as h } from './common.js';
import { api } from './api.js';
import { renderMarkdown } from '/core/markdown.js';

async function render(app, path) {
  const [{ text }, kb] = await Promise.all([api.note(path), api.kb()]);
  const { meta, html } = renderMarkdown(text);
  const ids = Array.isArray(meta.concepts) ? meta.concepts : [];
  const srcIds = Array.isArray(meta.sources) ? meta.sources : [];
  const byId = new Map(kb.concepts.map(c => [c.id, c]));
  const sources = new Map(kb.sources.map(s => [s.id, s]));
  const name = path.replace(/^notes\/|\.md$/g, '');
  const title = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/), topic = meta.topic;
  document.title = `${topic ? topicName(topic) : name} · Study KB`;
  app.innerHTML = `
    ${pageHead(title?.[1] ?? h(topic ? topicName(topic) : name), topic ? h([topicArea(topic), topicName(topic)].filter(Boolean).join(' / ')) : '',
      topic ? `<a class="btn primary" href="quiz.html?scope=${encodeURIComponent('topic:' + topic)}">Quiz this topic</a>` : '', backLink('library.html', 'Library'))}
    <article class="card note prose">${title ? html.replace(title[0], '') : html}</article>
    ${srcIds.length ? `<section class="card"><h2 class="card-head">Sources</h2><ol class="note-sources">${srcIds.map(id => `<li><a href="library.html?source=${encodeURIComponent(id)}">${h(sources.get(id)?.title ?? id)}</a></li>`).join('')}</ol></section>` : ''}
    ${ids.length ? `<section class="card"><h2 class="card-head">Quiz one concept</h2><div class="concept-links">${ids.map(id => `<a class="btn small" href="quiz.html?scope=${encodeURIComponent('concept:' + id)}">${h(byId.get(id)?.title ?? id)}</a>`).join('')}</div></section>` : ''}`;
  // Citations become the number of their source in the list below; the place cited is in the tooltip.
  app.querySelectorAll('.note a.cite').forEach(a => {
    const id = new URL(a.href).searchParams.get('source'), n = srcIds.indexOf(id);
    if (n < 0) return;
    const place = a.textContent.slice(id.length).trim();
    a.title = `${sources.get(id)?.title ?? id}${place ? `, ${place}` : ''}`;
    a.setAttribute('aria-label', `Source ${n + 1}: ${a.title}`);
    a.textContent = n + 1;
  });
}

export async function mount(app, { onKbChange }) {
  const path = new URLSearchParams(location.search).get('path') ?? '';
  await render(app, path);
  onKbChange(d => { if (d.paths.includes(path)) render(app, path); });
}
