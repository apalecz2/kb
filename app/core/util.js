// Small pure helpers shared by the logic modules. No I/O; runs in Node and the browser.

/** ISO 8601 timestamp in local time with offset, e.g. 2026-11-07T15:04:05.123-05:00 */
export function isoLocal(date = new Date()) {
  const pad = (n, w = 2) => String(Math.abs(n)).padStart(w, '0');
  const off = -date.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.trunc(off / 60))}:${pad(off % 60)}`;
}

/** Local calendar day of an event, taken from the offset it was recorded with. */
export function dayOf(ts) {
  if (/Z$/.test(ts)) return isoLocal(new Date(ts)).slice(0, 10);
  return ts.slice(0, 10);
}

/** Day string arithmetic on YYYY-MM-DD, timezone-free. */
export function addDays(day, n) {
  const d = new Date(day + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(a, b) {
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
}

/** ISO week key, e.g. 2026-W45 */
export function isoWeek(day) {
  const d = new Date(day + 'T00:00:00Z');
  const dow = (d.getUTCDay() + 6) % 7; // Mon=0
  d.setUTCDate(d.getUTCDate() - dow + 3); // Thursday of this week
  const year = d.getUTCFullYear();
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const week = 1 + Math.round(((d - jan4) / 86400000 - 3 + ((jan4.getUTCDay() + 6) % 7)) / 7);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

/** Heading text -> anchor slug (the rule in CLAUDE.md). */
export function slugify(text) {
  return text.toLowerCase().replace(/[^a-z0-9 -]/g, '').trim().replace(/ /g, '-');
}

/** Normalise a cloze answer for matching: case, accents, punctuation, a leading a/an/the. */
export function normalizeAnswer(s) {
  return String(s ?? '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/^(the|a|an) /, '');
}

/** Topic a concept belongs to, and every ancestor: networking/dns -> [networking, networking/dns] */
export function topicAncestors(topic) {
  const parts = topic.split('/');
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
}

export function inTopic(conceptTopic, topic) {
  return conceptTopic === topic || conceptTopic.startsWith(topic + '/');
}

/** Deterministic PRNG for tests; pass Math.random in the app. */
export function seededRandom(seed = 1) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Slug for ids made from free text: lowercase letters, digits and single hyphens. */
export function idSlug(text, max = 48) {
  return String(text ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/, '');
}

/** Claude's structured reply, or the JSON in its text when the structured field is missing. */
export function parseReply(structured, text) {
  if (structured != null) return structured;
  const t = String(text ?? '').trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  try { return JSON.parse(t); }
  catch { throw new Error(`Could not parse Claude's reply as JSON: ${t.slice(0, 500)}`); }
}

/** What a day adds up to for the streak: answers plus misses fixed. */
export const dayCount = d => (d?.attempts ?? 0) + (d?.fixes ?? 0);
