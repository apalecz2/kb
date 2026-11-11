// Topic rules that code can check (the full rules are in CLAUDE.md, "Choosing topics"). Pure.

export const TOPIC_RE = /^[a-z0-9]+(-[a-z0-9]+)*(\/[a-z0-9]+(-[a-z0-9]+)*){0,2}$/;
export const MAX_TOPIC_DEPTH = 3;
/** Areas Claude may start a new topic in (plus any area already in use). Keep in sync with CLAUDE.md. */
export const AREAS = ['networking', 'security', 'databases', 'distributed-systems', 'operating-systems', 'programming',
  'frontend', 'backend', 'cloud', 'devops', 'tools', 'it', 'data', 'machine-learning', 'project-management',
  'mathematics', 'science', 'business', 'design', 'languages', 'history'];
/** Words that name an aspect of a subject or a kind of document, not a subject. */
const ASPECT = /(^|-)(setup|installation|install|configuration|config|administration|admin|provisioning|usage|basics|fundamentals|getting-started|intro|introduction|overview|guide|notes|questions|tutorial|docs|documentation|wiki|wikipedia|misc|general)$/;
const FILLER = /(^|-)(guide|notes|basics|intro|introduction|overview|questions|tutorial|docs|documentation|wiki|wikipedia)(-|$)/;

/** Hard errors for a topic path, or [] if it is well formed. */
export function topicErrors(topic) {
  if (typeof topic !== 'string' || !topic) return ['topic is missing'];
  if (topic.split('/').length > MAX_TOPIC_DEPTH) return [`topic ${topic} has more than ${MAX_TOPIC_DEPTH} segments`];
  if (!TOPIC_RE.test(topic)) return [`topic ${topic} must be lowercase words joined by - and /, like networking/dns`];
  if (topic.split('/').length < 2) return [`topic ${topic} needs an area and a subject: <area>/${topic}, with the area from the allowed list`];
  return [];
}

/**
 * Rules for a topic Claude creates (not one the learner typed, not one already in use): a standard
 * or existing area, and segments that name a subject rather than an aspect of one. These are
 * errors, so Claude is asked to fix them before the draft is shown.
 */
export function newTopicErrors(topic, existing) {
  const [area, ...rest] = topic.split('/');
  const areas = new Set([...AREAS, ...existing.map(t => t.split('/')[0])]);
  const out = [];
  if (!areas.has(area)) {
    out.push(`new topic ${topic}: "${area}" is not a standard area. Use an existing area or one of ${AREAS.join(', ')}; products and tools such as docker, gcp or linux are subjects inside an area (devops/docker, cloud/gcp, operating-systems/linux)`);
  }
  const aspect = rest.find(seg => ASPECT.test(seg));
  if (aspect) {
    out.push(`new topic ${topic}: "${aspect}" names an aspect or a kind of document, not a subject. Use the subject's topic and put this material in a note named for the aspect (e.g. devops/docker with notes/devops/docker/setup.md)`);
  }
  return out;
}

const stem = seg => seg.replace(/ies$/, 'y').replace(/(s|es)$/, '');

/**
 * Soft checks for a topic the knowledge base doesn't have yet: likely duplicates of existing
 * topics, a new area, and words that name a source rather than a subject.
 * @param {string} topic
 * @param {string[]} existing  topics already in use
 * @param {string[]} sourceIds
 */
export function topicWarnings(topic, existing, sourceIds = []) {
  if (existing.includes(topic)) return [];
  const out = [];
  const segs = topic.split('/');
  const subject = segs.at(-1);
  for (const t of existing) {
    const ts = t.split('/');
    if (t.startsWith(topic + '/') || topic.startsWith(t + '/')) continue; // parent or child: fine
    if (stem(ts.at(-1)) === stem(subject)) { out.push(`new topic ${topic} looks like existing ${t}`); break; }
  }
  const areas = new Set(existing.map(t => t.split('/')[0]));
  if (!AREAS.includes(segs[0]) && !areas.has(segs[0])) out.push(`${topic} starts a new area "${segs[0]}" (existing: ${[...areas].sort().join(', ')})`);
  if (FILLER.test(subject) || sourceIds.includes(subject)) {
    out.push(`${topic} looks named after a source, not a subject`);
  }
  return out;
}

/** Existing topics with what is in them, for prompts and pages. */
export function topicSummary(concepts) {
  const by = new Map();
  for (const c of concepts) {
    const t = by.get(c.topic) ?? by.set(c.topic, { topic: c.topic, concepts: [] }).get(c.topic);
    t.concepts.push(c.title);
  }
  return [...by.values()].sort((a, b) => a.topic.localeCompare(b.topic));
}
