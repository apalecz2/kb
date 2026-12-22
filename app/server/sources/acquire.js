// Turns user input into a source: saves the original under sources/<id>/, extracts readable text
// next to it, and registers it in sources.json with where it came from, its version and when it
// was retrieved. Runs as a background job (lane "io"); nothing here calls Claude.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { idSlug, isoLocal } from '../../core/util.js';
import { htmlToMarkdown, decodeEntities } from './html.js';
import { PATHS } from '../repo.js';

export const KINDS = ['text', 'markdown', 'pdf', 'html', 'web', 'wikipedia', 'youtube', 'github', 'man'];
const UA = 'study-kb/1 (personal study tool; +https://github.com)';
const MAX_PAGE = 8 * 1024 * 1024;
const MAX_REPO_BYTES = 40 * 1024 * 1024;
const MAX_REPO_FILES = 3000;
const DOC_EXT = ['.md', '.mdx', '.markdown', '.rst', '.txt', '.adoc', '.asciidoc'];

function run(cmd, args, { cwd, timeout = 120_000, env } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, timeout, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env } }, (err, stdout, stderr) => {
      if (err) {
        const msg = err.code === 'ENOENT' ? `${cmd} is not installed` : (stderr || err.message).trim().split('\n').slice(-3).join(' ');
        reject(Object.assign(new Error(msg), { code: err.code }));
      } else resolve(stdout);
    });
  });
}

async function fetchText(url, { signal, accept = 'text/html,text/markdown,text/plain;q=0.9,*/*;q=0.5' } = {}) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: accept }, redirect: 'follow', signal });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const len = Number(res.headers.get('content-length') ?? 0);
  if (len > MAX_PAGE) throw new Error(`${url}: too large (${Math.round(len / 1e6)} MB)`);
  const text = await res.text();
  if (text.length > MAX_PAGE) throw new Error(`${url}: too large`);
  return { text, type: res.headers.get('content-type') ?? '', url: res.url };
}

/** A unique source id from a title. */
export function uniqueId(base, taken) {
  const root = idSlug(base, 40) || 'source';
  let id = root, n = 2;
  while (taken.has(id)) id = `${root}-${n++}`;
  return id;
}

/** WebVTT / SRT -> plain text with a [mm:ss] marker about once a minute. */
export function transcriptText(vtt) {
  const out = [];
  let last = '', lastMark = -60;
  for (const block of vtt.replace(/\r/g, '').split(/\n\n+/)) {
    const lines = block.split('\n');
    const timing = lines.find(l => l.includes('-->'));
    if (!timing) continue;
    const t = timing.split('-->')[0].trim().replace(',', '.').split(':').map(Number);
    while (t.length < 3) t.unshift(0);
    const secs = t[0] * 3600 + t[1] * 60 + t[2];
    const text = lines.slice(lines.indexOf(timing) + 1).join(' ').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    // Auto captions repeat the previous line as they roll; keep only what is new.
    const fresh = text.startsWith(last) ? text.slice(last.length).trim() : text;
    last = text;
    if (!fresh) continue;
    if (secs - lastMark >= 60) {
      out.push(`\n\n[${Math.floor(secs / 60)}:${String(Math.floor(secs % 60)).padStart(2, '0')}] `);
      lastMark = secs;
    }
    out.push(fresh + ' ');
  }
  return decodeEntities(out.join('')).replace(/ +/g, ' ').trim();
}

// ---------------------------------------------------------------- per kind
// Each returns { title, origin, version, retrieved, files: [{ name, data }], text: name } with
// file names relative to the source folder.

async function fromText(p) {
  if (!p.text?.trim()) throw new Error('Paste some text first');
  const md = p.kind === 'markdown';
  return { title: p.title || firstHeading(p.text) || 'Pasted text', origin: p.url || null, files: [{ name: md ? 'original.md' : 'original.txt', data: p.text }], text: md ? 'original.md' : 'original.txt' };
}

async function fromUpload(p, repo) {
  const up = p.upload;
  if (!up?.id || !/^[0-9a-f-]{36}$/.test(up.id)) throw new Error('Missing upload');
  const bytes = await repo.readBytes(`${PATHS.uploads}/${up.id}`);
  const ext = path.extname(up.name ?? '').toLowerCase();
  const base = path.basename(up.name ?? 'upload', ext);
  const title = p.title || base.replace(/[_-]+/g, ' ');
  if (ext === '.pdf') {
    const out = { title, origin: up.name, files: [{ name: 'original.pdf', data: bytes }], text: 'original.pdf', kind: 'pdf' };
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-pdf-'));
    try {
      await fs.writeFile(path.join(tmp, 'in.pdf'), bytes);
      await run('pdftotext', ['-enc', 'UTF-8', path.join(tmp, 'in.pdf'), path.join(tmp, 'out.txt')], { timeout: 300_000 });
      const pages = (await fs.readFile(path.join(tmp, 'out.txt'), 'utf8')).split('\f');
      if (!pages.at(-1).trim()) pages.pop();
      const text = pages.map((t, i) => `<!-- page ${i + 1} -->\n\n${t.trim()}`).join('\n\n');
      if (text.replace(/<!-- page \d+ -->/g, '').trim().length > 200) {
        out.files.push({ name: 'text.md', data: text });
        out.text = 'text.md';
        out.description = `${pages.length} pages; text extracted with pdftotext`;
      } else out.description = 'No text layer found (scanned PDF?). Claude reads the PDF directly.';
    } catch (e) {
      out.description = `Text not extracted (${e.message}); Claude reads the PDF directly.`;
    } finally { await fs.rm(tmp, { recursive: true, force: true }); }
    return out;
  }
  const raw = bytes.toString('utf8');
  if (['.html', '.htm'].includes(ext)) {
    const { title: t, markdown } = htmlToMarkdown(raw);
    return { title: p.title || t || title, origin: up.name, files: [{ name: 'original.html', data: bytes }, { name: 'text.md', data: markdown }], text: 'text.md', kind: 'html' };
  }
  if (['.vtt', '.srt'].includes(ext)) {
    return { title, origin: p.url || up.name, files: [{ name: `original${ext}`, data: bytes }, { name: 'text.md', data: transcriptText(raw) }], text: 'text.md', kind: p.url ? 'youtube' : 'text' };
  }
  if (['.md', '.markdown', '.mdx'].includes(ext)) return { title: p.title || firstHeading(raw) || title, origin: up.name, files: [{ name: 'original.md', data: bytes }], text: 'original.md', kind: 'markdown' };
  if (['.txt', '.text', '.rst', '.adoc'].includes(ext)) return { title, origin: up.name, files: [{ name: `original${ext}`, data: bytes }], text: `original${ext}`, kind: 'text' };
  throw new Error(`Unsupported file type ${ext || '(none)'}. Use PDF, Markdown, text, HTML, or a VTT/SRT transcript.`);
}

async function fromWeb(p, _repo, signal) {
  const urls = String(p.url ?? '').split(/\s+/).map(u => u.trim()).filter(Boolean);
  if (!urls.length) throw new Error('Enter at least one URL');
  if (urls.length > 50) throw new Error('At most 50 URLs per source');
  const files = [], pages = [];
  for (const [i, u] of urls.entries()) {
    if (!/^https?:\/\//.test(u)) throw new Error(`Not a web address: ${u}`);
    const n = String(i + 1).padStart(2, '0');
    const r = await fetchText(u, { signal });
    let md, title;
    if (/text\/(markdown|plain)|\.(md|txt)$/.test(r.type + ' ' + new URL(r.url).pathname)) { md = r.text; title = firstHeading(md); }
    else {
      ({ title, markdown: md } = htmlToMarkdown(r.text, r.url));
      files.push({ name: `page-${n}.html`, data: r.text });
    }
    files.push({ name: `page-${n}.md`, data: `<!-- ${r.url} -->\n\n${md}` });
    pages.push({ n, url: r.url, title: title || r.url });
  }
  let text = `page-01.md`;
  if (pages.length > 1) {
    files.push({ name: 'index.md', data: `# Pages\n\n${pages.map(x => `- page-${x.n}.md: ${x.title} (${x.url})`).join('\n')}\n` });
    text = 'index.md';
  }
  return { title: p.title || pages[0].title, origin: urls.length === 1 ? pages[0].url : urls.join(' '), files, text, description: pages.length > 1 ? `${pages.length} pages` : null };
}

async function fromWikipedia(p, _repo, signal) {
  const input = String(p.url ?? p.page ?? '').trim();
  if (!input) throw new Error('Enter a Wikipedia URL or article title');
  let lang = 'en', title = input;
  const m = input.match(/^https?:\/\/([a-z-]+)\.(?:m\.)?wikipedia\.org\/wiki\/([^?#]+)/);
  if (m) { lang = m[1]; title = decodeURIComponent(m[2]); }
  else if (/^https?:/.test(input)) throw new Error('Not a Wikipedia article URL');
  const api = `https://${lang}.wikipedia.org/w/api.php?` + new URLSearchParams({
    action: 'query', format: 'json', formatversion: '2', redirects: '1', prop: 'extracts|revisions|info',
    explaintext: '1', exsectionformat: 'wiki', rvprop: 'ids|timestamp', inprop: 'url', titles: title.replace(/_/g, ' '),
  });
  const r = await fetchText(api, { signal, accept: 'application/json' });
  const page = JSON.parse(r.text).query?.pages?.[0];
  if (!page || page.missing || !page.extract) throw new Error(`No Wikipedia article "${title}"`);
  const DROP = /^(references|external links|see also|further reading|notes|bibliography|sources|citations|footnotes)$/i;
  const out = [`# ${page.title}`, ''];
  let dropping = false;
  for (const line of page.extract.split('\n')) {
    const h = line.match(/^(={2,6})\s*(.*?)\s*\1\s*$/);
    if (h) {
      dropping = h[1].length === 2 ? DROP.test(h[2]) : dropping;
      if (!dropping) out.push('', `${'#'.repeat(h[1].length)} ${h[2]}`, '');
      continue;
    }
    if (!dropping) out.push(line);
  }
  const rev = page.revisions?.[0];
  return {
    title: p.title || `${page.title} (Wikipedia)`, origin: page.fullurl,
    version: rev ? `revision ${rev.revid} (${rev.timestamp})` : null,
    files: [{ name: 'original.json', data: r.text }, { name: 'text.md', data: out.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n' }],
    text: 'text.md',
  };
}

async function fromYouTube(p, _repo, signal) {
  const url = String(p.url ?? '').trim();
  if (p.text?.trim()) {
    const looksVtt = /-->/.test(p.text);
    return { title: p.title || 'Video transcript', origin: url || null, files: [{ name: 'text.md', data: looksVtt ? transcriptText(p.text) : p.text }], text: 'text.md' };
  }
  if (!/^https?:\/\/(www\.|m\.)?(youtube\.com|youtu\.be)\//.test(url)) throw new Error('Enter a YouTube URL, or paste the transcript');
  let info;
  try { info = JSON.parse(await run('yt-dlp', ['-J', '--skip-download', '--no-warnings', '--no-playlist', url], { timeout: 120_000 })); }
  catch (e) {
    throw new Error(e.code === 'ENOENT'
      ? 'yt-dlp is not installed, so the transcript cannot be downloaded. Install it (brew install yt-dlp), or open the video, choose "Show transcript", and paste it here.'
      : `yt-dlp failed: ${e.message}`);
  }
  const pick = tracks => {
    const langs = Object.keys(tracks ?? {}).filter(l => /^en(-|$)/.test(l)).sort((a, b) => (a === 'en' ? -1 : b === 'en' ? 1 : a.localeCompare(b)));
    for (const l of langs) { const t = tracks[l].find(x => x.ext === 'vtt'); if (t) return { lang: l, url: t.url }; }
    return null;
  };
  const manual = pick(info.subtitles), auto = pick(info.automatic_captions);
  const track = manual ?? auto;
  if (!track) throw new Error('This video has no English captions. Paste a transcript instead.');
  const vtt = (await fetchText(track.url, { signal, accept: 'text/vtt,*/*' })).text;
  const text = transcriptText(vtt);
  return {
    title: p.title || info.title || 'YouTube video', origin: info.webpage_url ?? url,
    version: `${info.id}${info.upload_date ? `, uploaded ${info.upload_date.replace(/(\d{4})(\d\d)(\d\d)/, '$1-$2-$3')}` : ''}`,
    description: `${manual ? 'Captions' : 'Auto-generated captions'} (${track.lang})${info.channel ? `, ${info.channel}` : ''}${info.duration ? `, ${Math.round(info.duration / 60)} min` : ''}. Timestamps are [mm:ss].`,
    files: [{ name: 'original.vtt', data: vtt }, { name: 'text.md', data: `# ${info.title ?? 'Transcript'}\n\n${text}\n` }],
    text: 'text.md',
  };
}

async function fromGitHub(p) {
  let repo = String(p.repo ?? p.url ?? '').trim(), sub = String(p.path ?? '').replace(/^\/+|\/+$/g, ''), ref = String(p.ref ?? '').trim();
  const m = repo.match(/^https?:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?(?:\/tree\/([^/]+)(?:\/(.*))?)?\/?$/);
  if (m) { repo = m[1]; ref ||= m[2] ?? ''; sub ||= (m[3] ?? '').replace(/\/+$/, ''); }
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('Enter a GitHub repository as owner/name or a github.com URL');
  if (sub.split('/').includes('..') || !/^[\w./ -]*$/.test(sub)) throw new Error('Invalid folder path');
  if (ref && !/^[\w./-]+$/.test(ref)) throw new Error('Invalid branch or tag');
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-git-'));
  try {
    const dir = path.join(tmp, 'repo');
    await run('git', ['clone', '--depth', '1', '--filter=blob:none', '--sparse', ...(ref ? ['--branch', ref] : []), `https://github.com/${repo}.git`, dir], { timeout: 300_000, env: { GIT_TERMINAL_PROMPT: '0' } });
    if (sub) await run('git', ['-C', dir, 'sparse-checkout', 'set', '--no-cone', `/${sub}/`], { timeout: 300_000 });
    else await run('git', ['-C', dir, 'sparse-checkout', 'disable'], { timeout: 300_000 });
    const commit = (await run('git', ['-C', dir, 'rev-parse', 'HEAD'])).trim();
    const base = path.join(dir, sub);
    const found = [];
    const walk = async d => {
      for (const e of await fs.readdir(d, { withFileTypes: true })) {
        if (e.name.startsWith('.')) continue;
        const f = path.join(d, e.name);
        if (e.isDirectory()) await walk(f);
        // isFile() is false for symlinks, which could point anywhere on this machine.
        else if (e.isFile() && DOC_EXT.includes(path.extname(e.name).toLowerCase())) found.push(f);
      }
    };
    try { await walk(base); } catch { throw new Error(`No folder "${sub}" in ${repo}`); }
    if (!found.length) throw new Error(`No documentation files (${DOC_EXT.join(' ')}) under ${sub || 'the repository root'}`);
    if (found.length > MAX_REPO_FILES) throw new Error(`${found.length} files is too many; choose a narrower folder (max ${MAX_REPO_FILES})`);
    const files = [], index = [];
    let bytes = 0;
    for (const f of found.sort()) {
      const data = await fs.readFile(f);
      bytes += data.length;
      if (bytes > MAX_REPO_BYTES) throw new Error(`More than ${MAX_REPO_BYTES / 1e6} MB of docs; choose a narrower folder`);
      const rel = path.relative(base, f).split(path.sep).join('/');
      files.push({ name: `files/${rel}`, data });
      const text = data.toString('utf8');
      const title = text.match(/^title:\s*['"]?(.+?)['"]?\s*$/m)?.[1] ?? firstHeading(text) ?? '';
      index.push(`- files/${rel}${title ? `: ${title}` : ''} (${Math.max(1, Math.round(data.length / 1024))} KB)`);
    }
    files.push({ name: 'index.md', data: `# ${repo}${sub ? `/${sub}` : ''}\n\nCommit ${commit}. ${found.length} files.\n\n${index.join('\n')}\n` });
    return {
      title: p.title || `${repo}${sub ? `/${sub}` : ''}`, origin: `https://github.com/${repo}/tree/${commit}/${sub}`.replace(/\/$/, ''),
      version: `commit ${commit}${ref ? ` (${ref})` : ''}`, files, text: 'index.md', description: `${found.length} files`,
    };
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
}

async function fromMan(p) {
  const page = String(p.page ?? '').trim(), section = String(p.section ?? '').trim();
  if (!/^[\w.:+-]+$/.test(page)) throw new Error('Enter a man page name, e.g. git-rebase or ls');
  if (section && !/^[1-9n][a-z]*$/.test(section)) throw new Error('Invalid section');
  let raw;
  try { raw = await run('man', [...(section ? [section] : []), page], { env: { MANPAGER: 'cat', PAGER: 'cat', MANWIDTH: '100', LANG: 'en_US.UTF-8' } }); }
  catch (e) { throw new Error(e.code === 'ENOENT' ? 'man is not available on this machine' : `No man page for ${page}: ${e.message}`); }
  const text = raw.replace(/.\x08/g, ''); // strip overstrike bold/underline, like col -b
  const version = text.trim().split('\n').at(-1).trim().replace(/\s{2,}/g, ' · ').slice(0, 120) || null;
  return {
    title: p.title || `man ${page}${section ? `(${section})` : ''}`, origin: `man ${section ? section + ' ' : ''}${page} on ${os.hostname()}`,
    version, files: [{ name: 'text.md', data: `# ${page}${section ? `(${section})` : ''}\n\n\`\`\`text\n${text.trim()}\n\`\`\`\n` }], text: 'text.md',
  };
}

const HANDLERS = { text: fromText, markdown: fromText, file: fromUpload, pdf: fromUpload, html: fromUpload, web: fromWeb, wikipedia: fromWikipedia, youtube: fromYouTube, github: fromGitHub, man: fromMan };

/** Job handler. params: { kind, title?, trust?, topic?, ...kind-specific fields } */
export async function acquire(ctx, { store }) {
  const p = ctx.params;
  const handler = HANDLERS[p.kind];
  if (!handler) throw new Error(`Unknown source kind ${p.kind}`);
  ctx.progress(`Fetching ${p.kind}`);
  try { return await addSource(ctx, store, p, handler); }
  // The upload is copied into sources/ on success and is useless on failure: remove it either way.
  finally { if (p.upload?.id) await store.repo.remove(`${PATHS.uploads}/${p.upload.id}`).catch(() => {}); }
}

async function addSource(ctx, store, p, handler) {
  const got = await handler(p, store.repo, ctx.signal);
  const kind = got.kind ?? (p.kind === 'file' ? 'text' : p.kind);
  const total = got.files.reduce((n, f) => n + Buffer.byteLength(f.data), 0);
  ctx.log(`retrieved ${got.files.length} file(s), ${Math.round(total / 1024)} KB`);

  let entry;
  await store.updateSources(async doc => {
    const id = uniqueId(got.title, new Set(doc.sources.map(s => s.id)));
    const dir = `${PATHS.sourceDir}/${id}`;
    for (const f of got.files) await store.repo.writeBytes(`${dir}/${f.name}`, typeof f.data === 'string' ? Buffer.from(f.data, 'utf8') : f.data);
    entry = {
      id, kind, title: got.title.slice(0, 200), origin: got.origin ?? null,
      trust: ['primary', 'reference', 'secondary'].includes(p.trust) ? p.trust : defaultTrust(kind),
      added: isoLocal().slice(0, 10), retrieved: isoLocal(), version: got.version ?? null,
      topic: p.topic || null, description: p.description || got.description || null,
      files: got.files.map(f => `${dir}/${f.name}`), text: `${dir}/${got.text}`, ingests: [],
    };
    doc.sources.push(entry);
    return doc;
  });
  return { summary: `Added source "${entry.title}"`, result: { source_id: entry.id } };
}

function defaultTrust(kind) {
  return { github: 'primary', man: 'primary', pdf: 'primary', wikipedia: 'reference', web: 'reference' }[kind] ?? 'secondary';
}

function firstHeading(text) {
  return String(text).match(/^#\s+(.+)$/m)?.[1]?.trim() ?? null;
}
