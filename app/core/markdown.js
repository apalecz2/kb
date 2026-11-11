// Notes markdown: frontmatter, heading anchors, source citations, and a minimal renderer
// (headings with slug ids, lists, code, blockquotes, tables, emphasis, inline code, links,
// citations). Escapes all HTML in the source. Pure; used by the server and the browser.
import { slugify } from './util.js';

const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function inline(s) {
  return esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(CITE, (m, id, rest) => `<a class="cite" href="library.html?source=${id}" title="Source: ${id}${rest}">${id}${rest}</a>`)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, t, href) =>
      /^(https?:|#|notes\/)/.test(href.replace(/&amp;/g, '&')) ? `<a href="${href}">${t}</a>` : t);
}

/** A source citation in a note: [@source-id] or [@source-id p. 12] or [@source-id §Section]. */
const CITE = /\[@([a-z0-9][a-z0-9-]*)([^\]\n]*)\]/g;

/** Source ids cited in a piece of markdown, in first-seen order. */
export function citations(text) {
  return [...new Set([...String(text).matchAll(CITE)].map(m => m[1]))];
}

/** Headings outside code fences: [{ level, text, slug, line }]. */
export function headings(body) {
  const out = [];
  let inCode = false;
  body.split('\n').forEach((line, i) => {
    if (/^```/.test(line)) { inCode = !inCode; return; }
    const h = !inCode && line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (h) out.push({ level: h[1].length, text: h[2], slug: slugify(h[2]), line: i });
  });
  return out;
}

/** Everything about a note that validation needs. */
export function noteInfo(src) {
  const { meta, body } = parseFrontmatter(src);
  const hs = headings(body);
  return { meta, body, headings: hs, anchors: new Set(hs.map(h => h.slug)), citations: citations(body) };
}

/** The text of the section under a heading anchor, up to the next heading of the same or higher level. */
export function sectionOf(src, anchor) {
  const { body } = parseFrontmatter(src);
  if (!anchor) return body;
  const lines = body.split('\n');
  const hs = headings(body);
  const i = hs.findIndex(h => h.slug === anchor);
  if (i < 0) return '';
  const end = hs.slice(i + 1).find(h => h.level <= hs[i].level);
  return lines.slice(hs[i].line, end ? end.line : lines.length).join('\n');
}

/** Serialise frontmatter in the flat format parseFrontmatter reads. */
export function formatFrontmatter(meta) {
  const val = v => (Array.isArray(v) ? `[${v.join(', ')}]` : String(v));
  return `---\n${Object.entries(meta).filter(([, v]) => v != null).map(([k, v]) => `${k}: ${val(v)}`).join('\n')}\n---\n`;
}

export function parseFrontmatter(src) {
  src = String(src).replace(/\r\n/g, '\n');
  src = String(src).replace(/\r\n/g, '\n');
  const m = src.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { meta: {}, body: src };
  const meta = {};
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^(\w+):\s*(.*)$/);
    if (!kv) continue;
    let v = kv[2].trim();
    if (v.startsWith('[') && v.endsWith(']')) v = v.slice(1, -1).split(',').map(x => x.trim()).filter(Boolean);
    meta[kv[1]] = v;
  }
  return { meta, body: src.slice(m[0].length) };
}

export function renderMarkdown(src) {
  const { meta, body } = parseFrontmatter(src);
  const lines = body.split('\n');
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line)) {
      const buf = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]);
      i++;
      out.push(`<pre><code>${esc(buf.join('\n'))}</code></pre>`);
      continue;
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      const n = h[1].length;
      out.push(`<h${n} id="${slugify(h[2])}">${inline(h[2])}</h${n}>`);
      i++; continue;
    }
    if (/^>\s?/.test(line)) {
      const buf = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) buf.push(lines[i++].replace(/^>\s?/, ''));
      out.push(`<blockquote>${inline(buf.join(' '))}</blockquote>`);
      continue;
    }
    if (/^\s*([-*]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const buf = [];
      while (i < lines.length && (/^\s*([-*]|\d+\.)\s+/.test(lines[i]) || /^\s{2,}\S/.test(lines[i]))) {
        if (/^\s*([-*]|\d+\.)\s+/.test(lines[i])) buf.push(lines[i].replace(/^\s*([-*]|\d+\.)\s+/, ''));
        else buf[buf.length - 1] += ' ' + lines[i].trim();
        i++;
      }
      const tag = ordered ? 'ol' : 'ul';
      out.push(`<${tag}>${buf.map(b => `<li>${inline(b)}</li>`).join('')}</${tag}>`);
      continue;
    }
    if (/^\|/.test(line)) {
      const rows = [];
      while (i < lines.length && /^\|/.test(lines[i])) rows.push(lines[i++]);
      const cells = r => r.replace(/^\||\|$/g, '').split('|').map(c => c.trim());
      const [head, , ...rest] = rows;
      out.push(`<table><thead><tr>${cells(head).map(c => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>` +
        rest.map(r => `<tr>${cells(r).map(c => `<td>${inline(c)}</td>`).join('')}</tr>`).join('') + '</tbody></table>');
      continue;
    }
    if (!line.trim()) { i++; continue; }
    const buf = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,6}\s|```|>|\||\s*([-*]|\d+\.)\s)/.test(lines[i])) buf.push(lines[i++]);
    out.push(`<p>${inline(buf.join(' '))}</p>`);
  }
  return { meta, html: out.join('\n') };
}
