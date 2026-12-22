// The fix card: teaches one missed answer in a few lines, then has the learner say it back.
// Also the quick recall that brings the same point back later in the session.
import { api } from './api.js';
import { icon, withCode, escapeHtml as h, action } from './common.js';
import { renderMarkdown } from '/core/markdown.js';

const md = s => renderMarkdown(s ?? '').html;
const MAX_WHY_WORDS = 45;

const promptHtml = q => (q.type === 'cloze' ? `<p>${h(q.text)}</p>` : md(q.prompt));

/** Whole sentences up to the word limit (always at least one), and whatever is left over. */
export function clip(text, words = MAX_WHY_WORDS) {
  const parts = String(text ?? '').trim().split(/(?<=[.!?])\s+/);
  let n = 0, i = 0;
  while (i < parts.length && (i === 0 || n + parts[i].split(/\s+/).length <= words)) n += parts[i++].split(/\s+/).length;
  return [parts.slice(0, i).join(' '), parts.slice(i).join(' ')];
}

/** The missed idea, as short as it can be. Two points at most; the rest is under "More". */
function ideaHtml({ question: q, missed, lesson }, teach = false) {
  const [why, moreWhy] = clip(q.explanation);
  const extra = [];
  let main;
  if (q.type === 'mc') main = `<p><b>${withCode(q.options[q.answer])}</b></p>${md(why)}`;
  else if (q.type === 'cloze') main = `<p>${h(q.text).replace('___', () => `<b>${h(q.accept[0])}</b>`)}</p>${md(why)}`;
  else {
    main = missed.slice(0, 2).map((m, i) => `<div class="point">${md(m.point)}</div>${m.note && i === 0 ? `<p>${h(m.note)}</p>` : ''}`).join('') || md(why);
    if (missed.length > 2) extra.push(`<p>Also missed:</p><ul>${missed.slice(2).map(m => `<li>${md(m.point)}</li>`).join('')}</ul>`);
    extra.push(md(q.explanation));
  }
  if (['mc', 'cloze'].includes(q.type) && moreWhy) extra.push(md(moreWhy));
  if (lesson) extra[teach ? 'unshift' : 'push'](`<div class="section-label">From your notes</div>${md(lesson)}`);
  return `<div class="idea">${main}</div>${extra.length ? `<details class="fold idea-more small"${teach ? ' open' : ''}><summary>${teach ? 'The short lesson' : 'More'}</summary>${extra.join('')}</details>` : ''}`;
}

/**
 * Show a fix card in `box`. `cover` (optional) is an element holding the answer, hidden along with
 * the idea once the learner starts writing, so they recall it instead of copying it.
 * `teach` opens the note section straight away, for material that is new or rusty.
 * Calls onDone('fixed' | 'skipped') once that is saved.
 */
export function showFix(box, fix, { title = 'Not quite', showQuestion = false, cover = null, teach = false, onDone }) {
  const turns = [];
  let busy = false;
  box.innerHTML = `<div class="fix">
    <h2 class="fix-title">${cover && !teach ? icon('x') : ''}${h(title)}</h2>
    ${showQuestion ? `<div class="fix-q">${promptHtml(fix.question)}</div>` : ''}
    <div class="fix-idea">${ideaHtml(fix, teach)}</div>
    <button class="ghost small hidden" data-peek>Peek at the answer</button>
    <div class="fix-chat" aria-live="polite"></div>
    <div class="fix-say">
      <label for="fix-text">Now say it in your own words</label>
      <textarea id="fix-text" rows="3" placeholder="One or two sentences. The answer hides while you write."></textarea>
      <div class="row"><button class="primary" data-check disabled>Check</button><span class="spacer"></span><button class="ghost small" data-later>Later</button></div>
    </div>
    <div class="fix-judge hidden"></div>
    <div class="fix-help small">Stuck? <button class="link" data-ask="explain">Explain it differently</button> · <button class="link" data-ask="example">Show an example</button> · <button class="link" data-ask="chat">Ask something</button></div>
    <p class="fix-error small hidden" role="alert"></p></div>`;
  const $ = s => box.querySelector(s);
  const ta = $('#fix-text'), judge = $('.fix-judge'), chat = $('.fix-chat'), say = $('.fix-say');
  const setCovered = on => {
    $('.fix-idea').classList.toggle('hidden', on);
    cover?.classList.toggle('hidden', on);
    $('[data-peek]').classList.toggle('hidden', !on);
  };
  const fail = e => { $('.fix-error').textContent = e?.message ?? ''; $('.fix-error').classList.toggle('hidden', !e); };
  const save = async (outcome, response) => {
    fail(null);
    try { await api.lesson({ attempt_id: fix.attempt_id, outcome, response }); }
    catch (e) { return fail(e); }
    onDone(outcome);
  };

  ta.addEventListener('input', () => { $('[data-check]').disabled = !ta.value.trim() || busy; if (ta.value.trim()) setCovered(true); });
  ta.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $('[data-check]').click(); });
  $('[data-peek]').addEventListener('click', () => setCovered(false));
  action($('[data-later]'), () => save('skipped'));
  $('[data-check]').addEventListener('click', () => {
    setCovered(false);
    $('[data-peek]').classList.add('hidden');
    say.classList.add('hidden');
    judge.classList.remove('hidden');
    judge.innerHTML = `<div class="section-label">You said</div><div class="your-answer">${h(ta.value.trim())}</div>
      <p>Does yours say the same thing?</p>
      <div class="row"><button class="primary" data-yes>Yes, I've got it</button><button data-no>Not yet</button></div>`;
    action(judge.querySelector('[data-yes]'), () => save('fixed', ta.value.trim()));
    judge.querySelector('[data-no]').addEventListener('click', () => {
      judge.classList.add('hidden');
      say.classList.remove('hidden');
      ask('explain', ta.value.trim());
      ta.value = '';
    });
    judge.querySelector('[data-yes]').focus();
  });
  box.querySelectorAll('[data-ask]').forEach(b => b.addEventListener('click', () => (b.dataset.ask === 'chat' ? openChat() : ask(b.dataset.ask, b.textContent))));

  function bubble(role, html) {
    chat.insertAdjacentHTML('beforeend', `<div class="turn ${role}"><span class="visually-hidden">${role === 'tutor' ? 'Tutor' : 'You'}: </span>${html}</div>`);
    return chat.lastElementChild;
  }
  /** A one-line box for talking to the tutor, under the conversation. */
  function openChat() {
    $('.chat-form')?.remove();
    chat.insertAdjacentHTML('afterend', `<form class="chat-form row"><input type="text" aria-label="Message to the tutor" placeholder="Answer, or ask something"><button>Send</button></form>`);
    const input = $('.chat-form input');
    $('.chat-form').addEventListener('submit', e => { e.preventDefault(); if (input.value.trim() && !busy) ask('chat', input.value.trim()); });
    input.focus();
  }
  async function ask(kind, text) {
    if (busy) return;
    busy = true;
    fail(null);
    $('.chat-form')?.remove();
    const mine = bubble('learner', h(text));
    const wait = bubble('tutor', '<span class="spinner"></span> Thinking…');
    const next = [...turns, { role: 'learner', text }];
    try {
      const r = await api.tutor({ attempt_id: fix.attempt_id, ask: kind, turns: next });
      if (!box.contains(chat)) return; // the learner moved on
      turns.splice(0, turns.length, ...next, { role: 'tutor', text: `${r.reply} ${r.question}`.trim() });
      wait.innerHTML = `${md(r.reply)}${r.question ? `<p><b>${h(r.question)}</b></p>` : ''}`;
      if (r.understood && kind === 'chat') {
        say.classList.add('hidden');
        $('.fix-help').classList.add('hidden');
        judge.classList.remove('hidden');
        judge.innerHTML = '<div class="row"><button class="primary" data-yes>Continue</button></div>';
        action(judge.querySelector('[data-yes]'), () => save('fixed', text));
        judge.querySelector('[data-yes]').focus();
      } else openChat();
    } catch (e) { wait.remove(); mine.remove(); fail(e); if (kind === 'chat') openChat(); }
    finally { busy = false; if (ta.isConnected) $('[data-check]').disabled = !ta.value.trim(); }
  }

  if (fix.stuck) ask('explain', 'This one keeps tripping me up. Can we look at it another way?');
}

/** The same point again, a few questions later, with nothing on screen to copy. */
export function showRecall(box, fix, { onDone }) {
  box.innerHTML = `<div class="fix">
    <h2 class="fix-title">Quick recall</h2>
    <p class="muted small">You fixed this a few minutes ago. What was the idea?</p>
    <div class="fix-q">${promptHtml(fix.question)}</div>
    <textarea id="fix-text" rows="3" aria-label="Your answer"></textarea>
    <div class="row mt"><button class="primary" data-show disabled>Show the answer</button></div>
    <div class="fix-idea mt2 hidden">${ideaHtml(fix)}<div class="row mt2"><button class="primary" data-yes>I had it</button><button data-no>Not quite</button></div></div></div>`;
  const $ = s => box.querySelector(s), ta = $('#fix-text');
  ta.addEventListener('input', () => { $('[data-show]').disabled = !ta.value.trim(); });
  ta.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $('[data-show]').click(); });
  $('[data-show]').addEventListener('click', () => { $('[data-show]').classList.add('hidden'); ta.readOnly = true; $('.fix-idea').classList.remove('hidden'); $('[data-yes]').focus(); });
  $('[data-yes]').addEventListener('click', onDone);
  // Didn't stick: the gap opens again, so it is offered as a fix next time instead of as a question.
  action($('[data-no]'), async () => { await api.lesson({ attempt_id: fix.attempt_id, outcome: 'skipped' }); onDone(); });
  ta.focus();
}
