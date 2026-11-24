// Settings: edit config.json. The server validates against app/schemas/config.schema.json.
import { topbar, boot, escapeHtml as h, action, toast } from './common.js';
import { api } from './api.js';

topbar('settings.html');

// [path, label, kind, hint, attrs]
const GROUPS = [
  ['Quizzing', [
    ['session_size', 'Questions per session', 'int', '', { min: 1, max: 200 }],
    ['streak_threshold', 'Streak threshold', 'int', 'Answers in a day for it to count toward the streak.', { min: 1 }],
    ['streak.repair_window_days', 'Repair window (days)', 'int', 'A missed day can be made up by answering more than the threshold on this many following days. 0 turns repair off.', { min: 0, max: 7 }],
    ['streak.freeze_every', 'Earn a freeze every (days)', 'int', 'Streak days needed to earn a freeze, which covers a missed day automatically. 0 turns freezes off.', { min: 0, max: 60 }],
    ['streak.max_freezes', 'Freezes you can bank', 'int', '', { min: 0, max: 10 }],
    ['unseen_days', 'Repeat after (days)', 'int', 'A question is not asked again within this many days unless you missed it.', { min: 0 }],
    ['mastered_stability_days', 'Mastered at (days)', 'num', 'FSRS stability at which a concept counts as mastered.', { min: 1 }],
    ['fsrs.request_retention', 'Target recall', 'num', 'FSRS schedules reviews so recall stays around this (0.7 to 0.99).', { min: 0.7, max: 0.99, step: 0.01 }],
    ['fsrs.maximum_interval', 'Longest interval (days)', 'int', '', { min: 1 }],
  ]],
  ['What sessions ask', [
    ['session.new_share', 'Share kept for new concepts', 'num', 'In a balanced session, this share goes to concepts you haven\'t answered yet (0.4 = 6 of 15). Due reviews and follow-ups get the rest; either side fills the other\'s unused space.', { min: 0, max: 1, step: 0.05 }],
    ['session.new_per_day', 'New concepts per day', 'int', 'Most new concepts started per day in balanced sessions, so reviews don\'t pile up later. Each new concept comes back for several reviews over the next weeks. 0 means no limit. "New material first" ignores it.', { min: 0, max: 500 }],
    ['session.new_order', 'Which new concepts first', 'select', 'Within a day\'s material, topics take turns and each follows the order of its notes.', { options: [['recent', 'Newest material first'], ['oldest', 'Oldest material first'], ['random', 'Random']] }],
    ['session.review_ahead', 'Review ahead to fill a session', 'bool', 'When nothing due or new is left, ask concepts that aren\'t due yet, weakest first. Reviewing early adds little to memory; turn off for shorter sessions instead.'],
  ]],
  ['Long answers', [
    ['long_answer.full_at', 'Counts as right at', 'num', 'Share of key points that schedules a long answer as a success (0.75 = 3 of 4).', { min: 0.5, max: 1, step: 0.05 }],
    ['long_answer.drills', 'Follow-ups for missed points', 'bool', 'When grading, Claude writes a short question for each point you missed; those are asked instead of the whole long question.'],
    ['long_answer.repeat_days', 'Repeat a long question after (days)', 'int', 'And only once its follow-ups are answered correctly.', { min: 1, max: 365 }],
    ['written_retry_days', 'Retry a missed written answer after (days)', 'int', 'Other questions and follow-ups on the concept come first.', { min: 0, max: 60 }],
  ]],
  ['Automation', [
    ['automation.review.enabled', 'Grade automatically', 'bool', 'Claude grades written answers when a session ends, or after the idle time below.'],
    ['automation.review.idle_seconds', 'Idle time (seconds)', 'int', 'Grade pending answers after this long without a new answer, e.g. if you close the tab.', { min: 5 }],
    ['automation.topup.enabled', 'Top up questions', 'bool', 'After a session, generate questions for any topic you studied that is running low.'],
    ['automation.topup.min_ready', 'Top up below', 'int', 'Ready (unseen) questions per topic.', { min: 1 }],
    ['automation.topup.n', 'Questions per top-up', 'int', '', { min: 1, max: 100 }],
    ['automation.topup.cooldown_hours', 'Cooldown (hours)', 'num', 'At most one automatic generate per topic in this window.', { min: 0 }],
    ['automation.rewrite_flagged', 'Rewrite flagged questions', 'bool', 'Flagged questions in a topic you studied are rewritten after the session.'],
    ['automation.save_quota', 'Save quota near limits', 'bool', 'When Claude reports you are near or over a usage limit, skip automatic top-ups so grading has room. Claude work that hits a limit always waits for the reset and continues on its own.'],
  ]],
  ['Claude', [
    ['generate.default_n', 'Questions per generate', 'int', '', { min: 1, max: 100 }],
    ['generate.type_mix.mc', 'Mix: multiple choice', 'num', 'Relative weights; they don\'t need to sum to 1.', { min: 0, step: 0.05 }],
    ['generate.type_mix.cloze', 'Mix: fill in', 'num', '', { min: 0, step: 0.05 }],
    ['generate.type_mix.short', 'Mix: short answer', 'num', '', { min: 0, step: 0.05 }],
    ['generate.type_mix.long', 'Mix: explain', 'num', '', { min: 0, step: 0.05 }],
    ['ingest.generate_after', 'Questions after ingest', 'int', 'Default for "then generate" when approving a draft.', { min: 0, max: 100 }],
    ['review.chunk_size', 'Answers per grading call', 'int', '', { min: 1, max: 200 }],
    ['review.model', 'Grading model', 'model', 'Empty uses your Claude Code default. e.g. claude-sonnet-5-5 is cheaper for grading.'],
    ['generate.model', 'Question model', 'model', ''],
    ['ingest.model', 'Ingest model', 'model', 'Ingesting benefits most from the strongest model.'],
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

boot(async app => {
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
    return `<label for="${id}">${h(label)}</label>${input}${hint ? `<span class="hint small muted">${h(hint)}</span>` : ''}`;
  };
  app.innerHTML = `<h1>Settings</h1><p class="muted small">Saved to <code>config.json</code>.</p>
    <form id="form">${GROUPS.map(([title, fields]) => `<section class="card"><fieldset><legend>${h(title)}</legend><div class="form-grid">${fields.map(field).join('')}</div></fieldset></section>`).join('')}
    <div class="row" style="margin-top:16px"><button class="primary" id="save">Save</button></div></form>`;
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
    toast('✓ Saved.', 'good');
  });
});
