// HTTP plumbing: routing, static files, auth, request bodies, server-sent events.
// The API itself lives in api.js.
import http from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { gzipSync, createGzip } from 'node:zlib';
import { timingSafeEqual } from 'node:crypto';
import { APP_DIR } from './store.js';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
};
const STATIC = [['/core/', path.join(APP_DIR, 'core')], ['/', path.join(APP_DIR, 'web')]];
// One shell serves every page of the app (web/shell.js picks the page from the address).
const PAGES = new Set(['quiz', 'dashboard', 'library', 'activity', 'settings', 'note'].map(p => `/${p}.html`));
const GZIP_FROM = 1024; // bytes; smaller bodies don't gain
const wantsGzip = req => /\bgzip\b/.test(req.headers['accept-encoding'] ?? '');
const JSON_LIMIT = 12 * 1024 * 1024;

export class HttpError extends Error {
  constructor(status, message, details) { super(message); this.status = status; this.details = details; }
}

export function send(res, status, body, headers = {}) {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'Cache-Control': 'no-store', ...headers,
  });
  res.end(data);
}

export async function readJSON(req) {
  if (!/^application\/json/.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'Send JSON with Content-Type: application/json');
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > JSON_LIMIT) throw new HttpError(413, 'Request body too large');
    chunks.push(c);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new HttpError(400, 'Body is not valid JSON'); }
}

/** A tiny router: add(method, '/api/things/:id', handler). Handlers get (req, res, params, url). */
export class Router {
  constructor() { this.routes = []; }
  add(method, pattern, handler) {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    this.routes.push({ method, re, keys, handler });
  }
  match(method, pathname) {
    let allowed = false;
    for (const r of this.routes) {
      const m = r.re.exec(pathname);
      if (!m) continue;
      if (r.method !== method) { allowed = true; continue; }
      return { handler: r.handler, params: Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])])) };
    }
    return allowed ? 'method' : null;
  }
}

function tokenOk(req, token) {
  if (!token) return true;
  const header = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
  const cookie = (req.headers.cookie ?? '').split(/;\s*/).map(c => c.split('=')).find(([k]) => k === 'kb_token')?.[1];
  const given = header ?? (cookie ? decodeURIComponent(cookie) : null);
  if (!given) return false;
  const a = Buffer.from(given), b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function loginPage(error = '') {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in</title>
<link rel="stylesheet" href="/style.css"><main class="narrow"><div class="card" style="width:min(420px,100%);margin:12vh auto">
<h1>Study KB</h1><p class="muted mt">Enter the access token printed when the server started.</p>
${error ? `<p class="banner bad">${error}</p>` : ''}
<form method="post" action="/login"><input type="password" name="token" autocomplete="current-password" aria-label="Access token" class="wide" autofocus>
<p class="flush mt"><button class="primary">Sign in</button></p></form></div></main>`;
}

async function serveStatic(req, res, pathname) {
  if (pathname === '/') { res.writeHead(302, { Location: '/quiz.html' }); return res.end(); }
  if (PAGES.has(pathname)) pathname = '/index.html';
  for (const [prefix, dir] of STATIC) {
    if (!pathname.startsWith(prefix)) continue;
    const rel = decodeURIComponent(pathname.slice(prefix.length));
    if (rel.split('/').some(p => p.startsWith('.'))) continue;
    const file = path.join(dir, rel);
    if (!file.startsWith(dir + path.sep)) continue;
    const st = await fs.stat(file).catch(() => null);
    if (!st?.isFile()) continue;
    // no-cache: the browser keeps its copy but asks each time, and gets a 304 unless the file changed.
    const type = MIME[path.extname(file)] ?? 'application/octet-stream';
    const etag = `W/"${st.size}-${Math.round(st.mtimeMs)}"`;
    const headers = { 'Cache-Control': 'no-cache', ETag: etag, Vary: 'Accept-Encoding', 'X-Content-Type-Options': 'nosniff' };
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
    const zip = st.size >= GZIP_FROM && /text|javascript|json|svg/.test(type) && wantsGzip(req);
    res.writeHead(200, { ...headers, 'Content-Type': type, ...(zip ? { 'Content-Encoding': 'gzip' } : { 'Content-Length': st.size }) });
    if (req.method === 'HEAD') return res.end();
    const body = createReadStream(file);
    return (zip ? body.pipe(createGzip()) : body).pipe(res);
  }
  send(res, 404, 'Not found');
}

/**
 * @param {Router} router
 * @param {{ token: string|null }} opts
 */
export function createHttpServer(router, { token }) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      // Sign-in (only when a token is configured).
      if (token && url.pathname === '/login') {
        let given = url.searchParams.get('token');
        if (req.method === 'POST') {
          const body = await new Promise(r => { let s = ''; req.on('data', d => { s += d; if (s.length > 4096) req.destroy(); }); req.on('end', () => r(s)); });
          given = new URLSearchParams(body).get('token');
        }
        if (given != null) {
          const ok = tokenOk({ headers: { authorization: `Bearer ${given}` } }, token);
          if (ok) {
            res.writeHead(302, { Location: '/quiz.html', 'Set-Cookie': `kb_token=${encodeURIComponent(given)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000` });
            return res.end();
          }
          return send(res, 401, loginPage('That token is not right.'), { 'Content-Type': 'text/html; charset=utf-8' });
        }
        return send(res, 200, loginPage(), { 'Content-Type': 'text/html; charset=utf-8' });
      }
      // Without a token the server only listens on localhost; refuse other Host names so a
      // DNS-rebinding page (evil.com pointed at 127.0.0.1) cannot use it.
      if (!token && !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host ?? '')) {
        return send(res, 403, { error: 'Unknown Host. Open the app at http://localhost' });
      }
      if (!tokenOk(req, token) && url.pathname !== '/style.css') {
        if (url.pathname.startsWith('/api/')) return send(res, 401, { error: 'Sign in first' });
        res.writeHead(302, { Location: '/login' });
        return res.end();
      }
      // Writes must come from our own pages: a browser always sends Origin on cross-site POSTs.
      if (!['GET', 'HEAD'].includes(req.method) && req.headers.origin) {
        let originHost;
        try { originHost = new URL(req.headers.origin).host; } catch { originHost = null; }
        if (originHost !== req.headers.host) return send(res, 403, { error: 'Cross-origin request refused' });
      }
      if (url.pathname.startsWith('/api/')) {
        const m = router.match(req.method, url.pathname);
        if (m === 'method') return send(res, 405, { error: 'Method not allowed' });
        if (!m) return send(res, 404, { error: `No such endpoint: ${req.method} ${url.pathname}` });
        const out = await m.handler(req, res, m.params, url);
        if (out !== undefined && !res.headersSent) {
          const json = Buffer.from(JSON.stringify(out));
          const zip = json.length >= GZIP_FROM && wantsGzip(req);
          send(res, 200, zip ? gzipSync(json) : json, zip ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : {});
        }
        return;
      }
      if (!['GET', 'HEAD'].includes(req.method)) return send(res, 405, 'Method not allowed');
      await serveStatic(req, res, url.pathname);
    } catch (e) {
      const status = e.status ?? (e.code === 'ENOENT' ? 404 : 500);
      if (status >= 500) console.error(e);
      if (!res.headersSent) send(res, status, { error: e.message, ...(e.details ? { details: e.details } : {}) });
      else res.end();
    }
  });
}

/** Server-sent events hub: one stream per open page. */
export class EventHub {
  constructor() { this.clients = new Set(); }
  attach(req, res) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 3000\n\n');
    this.clients.add(res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => { clearInterval(ping); this.clients.delete(res); });
  }
  broadcast(event, data) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of this.clients) c.write(msg);
  }
  close() { for (const c of this.clients) c.end(); this.clients.clear(); }
}
