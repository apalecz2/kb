// Client for the server's JSON API, plus the live event stream. The pages' only way to the data.

async function request(method, path, body, headers = {}) {
  const opts = { method, headers: { ...headers } };
  if (body instanceof Blob || body instanceof ArrayBuffer) opts.body = body;
  else if (body !== undefined) { opts.body = JSON.stringify(body); opts.headers['Content-Type'] = 'application/json'; }
  let res;
  try { res = await fetch(path, opts); }
  catch { throw new Error('Cannot reach the server. Is `npm start` still running?'); }
  if (res.status === 401) { location.href = '/login'; throw new Error('Sign in first'); }
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
  if (!res.ok) throw Object.assign(new Error(data?.error ?? `HTTP ${res.status}`), { status: res.status, details: data?.details });
  return data;
}

export const get = path => request('GET', path);
export const post = (path, body = {}) => request('POST', path, body);
export const put = (path, body) => request('PUT', path, body);
export const del = path => request('DELETE', path);

export function upload(file) {
  return request('POST', '/api/uploads', file, { 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(file.name) });
}

const q = params => new URLSearchParams(Object.entries(params).filter(([, v]) => v != null)).toString();
export const api = {
  kb: () => get('/api/kb'),
  preview: (scope, size, mix) => get(`/api/session/preview?${q({ scope, size, mix })}`),
  startSession: (scope, size, mix) => post('/api/sessions', { scope, size, mix }),
  endSession: id => post(`/api/sessions/${encodeURIComponent(id)}/end`),
  session: id => get(`/api/sessions/${encodeURIComponent(id)}`),
  attempt: body => post('/api/attempts', body),
  lesson: body => post('/api/lessons', body),
  tutor: body => post('/api/tutor', body),
  flag: body => post('/api/flags', body),
  reviews: since => get(`/api/reviews?${q({ since })}`),
  review: () => post('/api/review'),
  dispute: (attemptId, note) => post(`/api/reviews/${encodeURIComponent(attemptId)}/dispute`, { note }),
  regrade: days => post('/api/regrade', { days }),
  questions: ids => get(`/api/questions?${q({ ids: ids.join(',') })}`),
  note: path => get(`/api/notes?${q({ path })}`),
  notes: () => get('/api/notes/index'),
  sources: () => get('/api/sources'),
  source: id => get(`/api/sources/${encodeURIComponent(id)}`),
  sourceText: (id, file) => get(`/api/sources/${encodeURIComponent(id)}/text?${q({ file })}`),
  addSource: body => post('/api/sources', body),
  removeSource: id => del(`/api/sources/${encodeURIComponent(id)}`),
  plan: (id, goal) => post(`/api/sources/${encodeURIComponent(id)}/plan`, { goal }),
  ingest: (id, body) => post(`/api/sources/${encodeURIComponent(id)}/ingest`, body),
  ingestTogether: body => post('/api/ingest', body),
  draft: id => get(`/api/drafts/${encodeURIComponent(id)}`),
  approve: (id, body) => post(`/api/drafts/${encodeURIComponent(id)}/approve`, body),
  revise: (id, feedback) => post(`/api/drafts/${encodeURIComponent(id)}/revise`, { feedback }),
  discard: id => post(`/api/drafts/${encodeURIComponent(id)}/discard`),
  generate: body => post('/api/generate', body),
  jobs: () => get('/api/jobs'),
  job: id => get(`/api/jobs/${encodeURIComponent(id)}`),
  cancel: id => post(`/api/jobs/${encodeURIComponent(id)}/cancel`),
  validate: () => get('/api/validate'),
  usage: () => get('/api/usage'),
  focus: body => put('/api/focus', body),
  config: () => get('/api/config'),
  saveConfig: config => put('/api/config', { config }),
};

// ----------------------------------------------------------------- live events

const listeners = { job: new Set(), kb: new Set(), usage: new Set(), open: new Set() };
let source = null;

function connect() {
  if (source) return;
  source = new EventSource('/api/events');
  source.addEventListener('job', e => { const j = JSON.parse(e.data); listeners.job.forEach(f => f(j)); });
  source.addEventListener('kb', e => { const d = JSON.parse(e.data); listeners.kb.forEach(f => f(d)); });
  source.addEventListener('usage', e => { const d = JSON.parse(e.data); listeners.usage.forEach(f => f(d)); });
  source.addEventListener('open', () => listeners.open.forEach(f => f()));
}

// Close the stream when leaving the page. A page kept in the back/forward cache would otherwise
// hold its connection open, and browsers allow only six per host.
addEventListener('pagehide', () => { source?.close(); source = null; });
addEventListener('pageshow', e => { if (e.persisted && Object.values(listeners).some(s => s.size)) connect(); });

/** Subscribe to 'job' (a job changed), 'kb' (files changed), 'usage' (Claude limit status) or 'open' (stream (re)connected). */
export function on(event, fn) {
  connect();
  listeners[event].add(fn);
  return () => listeners[event].delete(fn);
}

/** Call fn at most once per `ms` after bursts of kb changes. */
export function onKbChange(fn, ms = 300) {
  let t = null;
  return on('kb', d => { clearTimeout(t); t = setTimeout(() => fn(d), ms); });
}
