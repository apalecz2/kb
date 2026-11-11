// HTML -> Markdown for saving web pages as readable source text. Keeps the main content
// (<main>, else the largest <article>, else <body>) and drops navigation, chrome and scripts.
// Deliberately small: it only has to produce text Claude can read and cite, not a faithful copy.

const SKIP = new Set(['script', 'style', 'noscript', 'svg', 'template', 'iframe', 'nav', 'header', 'footer', 'aside', 'form', 'button', 'select', 'canvas', 'dialog', 'head']);
const BLOCK = new Set(['p', 'div', 'section', 'article', 'main', 'figure', 'figcaption', 'table', 'dl', 'details', 'summary', 'hr', 'address', 'center']);
const VOID = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'wbr', 'source', 'area', 'col', 'embed', 'param', 'track']);

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', copy: '©', reg: '®', trade: '™', times: '×', larr: '←', rarr: '→', harr: '↔', middot: '·', bull: '•', laquo: '«', raquo: '»', para: '¶', sect: '§', deg: '°', plusmn: '±', le: '≤', ge: '≥', ne: '≠' };

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(n); } catch { return m; }
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

function pickMain(html) {
  const body = html.match(/<body\b[^>]*>([\s\S]*)<\/body>/i)?.[1] ?? html;
  const main = body.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i) ?? body.match(/<[a-z]+\b[^>]*role=["']main["'][^>]*>([\s\S]*)/i);
  if (main && main[1].length > 500) return main[1];
  const articles = [...body.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article>/gi)].map(m => m[1]).sort((a, b) => b.length - a.length);
  if (articles[0]?.length > 500) return articles[0];
  return body;
}

/** @returns {{ title: string|null, markdown: string }} */
export function htmlToMarkdown(html, baseUrl = null) {
  html = String(html).replace(/<!--[\s\S]*?-->/g, '');
  const title = decodeEntities(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '').replace(/\s+/g, ' ').trim() || null;
  const src = pickMain(html);
  const out = [];
  const skip = [];          // names of skipped elements we are inside
  const lists = [];         // 'ul' | 'ol' with counters
  const links = [];         // { at, href }
  let pre = 0, row = null, firstRowDone = new WeakSet(), table = null;
  const emit = s => out.push(s);
  const block = () => emit('\n\n');
  const abs = href => { try { return new URL(decodeEntities(href), baseUrl ?? undefined).href; } catch { return null; } };

  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)>|([^<]+)|(<)/g;
  let m;
  while ((m = re.exec(src))) {
    const [, close, rawName, attrs, text, lt] = m;
    if (text != null || lt) {
      if (skip.length) continue;
      const t = decodeEntities(text ?? '<');
      emit(pre ? t : t.replace(/\s+/g, ' '));
      continue;
    }
    const name = rawName.toLowerCase();
    if (skip.length) {
      if (name === skip[skip.length - 1]) { if (close) skip.pop(); else if (!VOID.has(name)) skip.push(name); }
      continue;
    }
    if (!close && SKIP.has(name) && !VOID.has(name) && !/\/\s*$/.test(attrs)) { skip.push(name); continue; }
    if (name === 'table') table = close ? null : {};
    if (/^h[1-6]$/.test(name)) { block(); if (!close) emit('#'.repeat(Number(name[1])) + ' '); continue; }
    if (BLOCK.has(name)) { block(); if (name === 'hr' && !close) emit('---\n\n'); continue; }
    switch (name) {
      case 'br': emit('\n'); break;
      case 'pre': if (!close) { pre++; block(); emit('```\n'); } else { pre = Math.max(0, pre - 1); emit('\n```'); block(); } break;
      case 'code': if (!pre) emit('`'); break;
      case 'strong': case 'b': emit('**'); break;
      case 'em': case 'i': emit('*'); break;
      case 'blockquote': block(); if (!close) emit('> '); break;
      case 'ul': case 'ol':
        if (!close) { if (!lists.length) block(); lists.push({ type: name, n: 0 }); }
        else { lists.pop(); if (!lists.length) block(); }
        break;
      case 'li': if (!close) { const l = lists[lists.length - 1]; emit('\n' + '  '.repeat(Math.max(0, lists.length - 1)) + (l?.type === 'ol' ? `${++l.n}. ` : '- ')); } break;
      case 'dt': if (!close) emit('\n\n**'); else emit('**'); break;
      case 'dd': if (!close) emit('\n: '); break;
      case 'tr': if (!close) { row = { cells: 0 }; emit('\n| '); } else if (row) { if (table && !firstRowDone.has(table)) { firstRowDone.add(table); emit('\n|' + ' --- |'.repeat(row.cells || 1)); } row = null; } break;
      case 'td': case 'th': if (close) { emit(' | '); if (row) row.cells++; } break;
      case 'img': { const alt = attrs.match(/\balt=["']([^"']+)["']/i)?.[1]; if (alt) emit(`[image: ${decodeEntities(alt)}]`); break; }
      case 'a':
        if (!close) links.push({ at: out.length, href: attrs.match(/\bhref=["']([^"']*)["']/i)?.[1] ?? null });
        else {
          const l = links.pop();
          if (!l) break;
          const inner = out.splice(l.at).join('');
          const href = l.href && !l.href.startsWith('#') && !/^javascript:/i.test(l.href) ? abs(l.href) : null;
          emit(href && inner.trim() && /^https?:/.test(href) ? `[${inner.trim()}](${href})` : inner);
        }
        break;
      default: break;
    }
  }
  // Tidy whitespace outside code fences; keep code exactly as it was.
  let inCode = false;
  const lines = out.join('').split('\n').map(line => {
    if (/^\s*```/.test(line)) { inCode = !inCode; return line.trim(); }
    if (inCode) return line;
    const lead = line.match(/^ */)[0];
    const rest = line.trim().replace(/\*\*\s*\*\*/g, '');
    return /^([-:|]|\d+\.)/.test(rest) ? lead + rest : rest; // keep list nesting only
  });
  const markdown = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { title, markdown };
}
