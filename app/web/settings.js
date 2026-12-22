// Settings: edit config.json. The server validates against app/schemas/config.schema.json.
import { pageHead, escapeHtml as h, action, toast } from './common.js';
import { api } from './api.js';

// [path, label, kind, hint, attrs]
const GROUPS = [
  ['Sessions and streaks', [
    ['session_size', 'Questions per session', 'int', '', { min: 1, max: 200 }],
    ['streak_threshold', 'Answers for a streak day', 'int', 'Fixed misses count too.', { min: 1 }],
    ['streak.repair_window_days', 'Days to repair a missed day', 'int', 'Answer extra within this many days to save your streak. 0 turns this off.', { min: 0, max: 7 }],
    ['streak.freeze_every', 'Streak days to earn a freeze', 'int', 'A freeze covers a missed day automatically. 0 turns freezes off.', { min: 0, max: 60 }],
    ['streak.max_freezes', 'Most freezes saved up', 'int', '', { min: 0, max: 10 }],
    ['unseen_days', 'Days before a question repeats', 'int', 'Sooner only if you missed it.', { min: 0 }],
    ['mastered_stability_days', 'Mastered when it holds for (days)', 'num', 'How long your memory of a concept should last before it counts as mastered.', { min: 1 }],
    ['fsrs.request_retention', 'Target recall', 'num', 'Reviews are timed so you remember about this share: 0.9 is 90%. Higher means more reviews.', { min: 0.7, max: 0.99, step: 0.01 }],
    ['fsrs.maximum_interval', 'Longest gap between reviews (days)', 'int', '', { min: 1 }],
  ]],
  ['New material', [
    ['session.new_share', 'Share kept for new concepts', 'num', '0.4 is 4 of 10 questions. Due reviews get the rest, and either side fills space the other leaves.', { min: 0, max: 1, step: 0.05 }],
    ['session.new_per_day', 'New concepts per day', 'int', 'A limit keeps reviews from piling up later. 0 means no limit.', { min: 0, max: 500 }],
    ['session.new_order', 'Which new concepts first', 'select', 'Topics take turns, each in the order of its notes.', { options: [['recent', 'Newest material first'], ['oldest', 'Oldest material first'], ['random', 'Random']] }],
    ['session.review_ahead', 'Fill sessions with early reviews', 'bool', 'When nothing due or new is left, ask weaker concepts early. Turn off for shorter sessions.'],
  ]],
  ['Long answers', [
    ['long_answer.full_at', 'Counts as right at', 'num', 'Share of key points covered: 0.75 is 3 of 4.', { min: 0.5, max: 1, step: 0.05 }],
    ['long_answer.drills', 'Follow-ups for missed points', 'bool', 'Claude writes a short question for each point you missed, instead of repeating the long one.'],
    ['long_answer.repeat_days', 'Days before a long question repeats', 'int', 'And only once you get its follow-ups right.', { min: 1, max: 365 }],
    ['written_retry_days', 'Days before retrying a missed written answer', 'int', 'Other questions on the concept come first.', { min: 0, max: 60 }],
  ]],
  ['Automation', [
    ['automation.review.enabled', 'Grade automatically', 'bool', 'Claude grades written answers shortly after you save them.'],
    ['automation.review.idle_seconds', 'Wait before grading (seconds)', 'int', 'Longer waits grade more answers in one go and use less of Claude.', { min: 5 }],
    ['automation.topup.enabled', 'Write more questions', 'bool', 'After a session, for topics you studied that are running low.'],
    ['automation.topup.min_ready', 'Running low means fewer than', 'int', 'Questions ready in a topic.', { min: 1 }],
    ['automation.topup.n', 'Questions written each time', 'int', '', { min: 1, max: 100 }],
    ['automation.topup.cooldown_hours', 'Hours between top-ups', 'num', 'For the same topic.', { min: 0 }],
    ['automation.rewrite_flagged', 'Rewrite flagged questions', 'bool', 'After the session you flagged them in.'],
    ['automation.save_quota', 'Go easy near usage limits', 'bool', 'Stop writing extra questions when you are close to a Claude limit, so grading still has room.'],
  ]],
  ['Writing and models', [
    ['generate.default_n', 'Questions written on request', 'int', '', { min: 1, max: 100 }],
    ['generate.type_mix.mc', 'Weight: multiple choice', 'num', 'Weights set how often Claude writes each type. They don\'t need to add up to 1.', { min: 0, step: 0.05 }],
    ['generate.type_mix.cloze', 'Weight: fill in', 'num', '', { min: 0, step: 0.05 }],
    ['generate.type_mix.short', 'Weight: short answer', 'num', '', { min: 0, step: 0.05 }],
    ['generate.type_mix.long', 'Weight: explain', 'num', '', { min: 0, step: 0.05 }],
    ['ingest.generate_after', 'Questions after approving notes', 'int', 'You can change it each time.', { min: 0, max: 100 }],
    ['review.chunk_size', 'Answers graded at a time', 'int', '', { min: 1, max: 200 }],
    ['review.model', 'Grading model', 'model', 'Empty uses your Claude Code default. A smaller model is cheaper for grading.'],
    ['generate.model', 'Question model', 'model', ''],
    ['ingest.model', 'Note-writing model', 'model', 'This benefits most from the strongest model.'],
  ]],
  ['Server', [
    ['serve.port', 'Port', 'int', 'Takes effect when the server restarts.', { min: 1, max: 65535 }],
    ['serve.host', 'Listen on', 'text', '127.0.0.1 for this machine only; 0.0.0.0 for your network (a token is then required).'],
  ]],
];

const getPath = (o, p) => p.split('.').reduce((x, k) => x?.[k], o);
function setPath(o, p, v) {
  const keys = p.split('.');
  let x = o;
  for (const k of keys.slice(0, -1)) x = x[k] ??= {};
  if (v === undefined) delete x[keys.at(-1)]; else x[keys.at(-1)] = v;
}

export async function mount(app) {
  const { config, automation_defaults } = await api.config();
  const LONG_DEFAULTS = { long_answer: { full_at: 0.75, drills: true, repeat_days: 30 }, written_retry_days: 3, session: { new_share: 0.4, new_per_day: 20, new_order: 'recent', review_ahead: true }, streak: { repair_window_days: 2, freeze_every: 7, max_freezes: 2 } };
  const value = p => getPath(config, p) ?? (p.startsWith('automation.') ? getPath({ automation: automation_defaults }, p) : getPath(LONG_DEFAULTS, p));
  const field = ([p, label, kind, hint, attrs = {}]) => {
    const id = `f-${p.replace(/\./g, '-')}`;
    const v = value(p);
    const a = Object.entries(attrs).filter(([k]) => k !== 'options').map(([k, x]) => `${k}="${x}"`).join(' ');
    const input = kind === 'bool' ? `<input type="checkbox" id="${id}" ${v ? 'checked' : ''}>`
      : kind === 'select' ? `<select id="${id}">${attrs.options.map(([val, text]) => `<option value="${h(val)}"${val === v ? ' selected' : ''}>${h(text)}</option>`).join('')}</select>`
      : kind === 'int' || kind === 'num' ? `<input type="number" id="${id}" value="${h(v ?? '')}" ${kind === 'int' ? 'step="1"' : ''} ${a}>`
      : `<input type="text" id="${id}" value="${h(v ?? '')}" placeholder="${kind === 'model' ? 'default' : ''}">`;
    return `<div class="setting"><div><label for="${id}">${h(label)}</label>${hint ? `<p id="${id}-hint">${h(hint)}</p>` : ''}</div>${hint ? input.replace(' id=', ` aria-describedby="${id}-hint" id=`) : input}</div>`;
  };
  const slug = t => t.toLowerCase().replace(/ /g, '-');
  app.innerHTML = `${pageHead('Settings')}
    <nav class="side-nav" aria-label="Settings sections">${GROUPS.map(([t]) => `<a href="#${slug(t)}">${h(t)}</a>`).join('')}</nav>
    <form id="form">${GROUPS.map(([title, fields]) => `<section class="card" id="${slug(title)}"><h2 class="card-head">${h(title)}</h2>${fields.map(field).join('')}</section>`).join('')}
    <div class="save-bar hidden" role="status"><span>You have unsaved changes.</span><span class="spacer"></span><button type="button" class="ghost" id="discard">Discard</button><button class="primary" id="save">Save</button></div></form>`;
  const form = app.querySelector('#form'), bar = app.querySelector('.save-bar');
  form.addEventListener('input', () => bar.classList.remove('hidden'));
  app.querySelector('#discard').addEventListener('click', () => { form.reset(); bar.classList.add('hidden'); });
  action(app.querySelector('#save'), async () => {
    const next = structuredClone(config);
    for (const [, fields] of GROUPS) for (const [p, , kind] of fields) {
      const el = app.querySelector(`#f-${p.replace(/\./g, '-')}`);
      if (kind === 'bool') setPath(next, p, el.checked);
      else if (kind === 'int' || kind === 'num') { if (el.value !== '') setPath(next, p, Number(el.value)); }
      else if (kind === 'select') setPath(next, p, el.value);
      else if (kind === 'model') setPath(next, p, el.value.trim() || null);
      else if (el.value.trim()) setPath(next, p, el.value.trim());
    }
    await api.saveConfig(next);
    toast('Settings saved.', 'good');
    mount(app);
  });
}
