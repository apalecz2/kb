import { icon, pageHead, topicName, topicArea, issuesBanner, escapeHtml as h, pct, noteHref, action, toast, activeJobs, dayName, relativeDay, plural } from './common.js';
import { api } from './api.js';
import { addDays, isoWeek, daysBetween, dayCount, dayOf } from '/core/util.js';
import { conceptIndex } from '/core/schema.js';
import { renderMarkdown } from '/core/markdown.js';
import { forceGraph } from './graphview.js';

const tip = Object.assign(document.createElement('div'), { id: 'tooltip', className: 'hidden' });
let kb, app, openTopic = null; // the topic whose detail row is open, kept across re-renders

/** Chart.js is only needed here, so it loads on the first visit. */
let chartLib = null;
const loadCharts = () => (chartLib ??= new Promise((resolve, reject) => {
  document.head.append(Object.assign(document.createElement('script'), { src: 'vendor/chart.umd.min.js', onload: resolve, onerror: () => { chartLib = null; reject(new Error('Could not load the charts')); } }));
}));

async function load() {
  kb = await api.kb();
  kb.index = conceptIndex(kb.concepts);
  kb.state = { concepts: kb.concept_state };
}

export async function mount(el, { on, onKbChange, signal }) {
  app = el;
  await Promise.all([load(), loadCharts()]);
  if (signal.aborted) return;
  document.body.append(tip);
  render();
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', render, { signal });
  onKbChange(async () => { await load(); render(); });
  on('job', j => { if (j.kind === 'review') pendingTile(); });
  return () => {
    charts.splice(0).forEach(c => c.destroy());
    gv?.destroy();
    gv = null;
    hideTip();
    tip.remove();
    document.body.style.overflow = '';
  };
}

/** A theme colour as rgb() for the canvas charts: the variables are light-dark() pairs, which a canvas can't read. */
const css = name => { tip.style.outlineColor = `var(${name})`; return getComputedStyle(tip).outlineColor; };
const qs = s => app.querySelector(s);
const charts = [];

function render() {
  charts.splice(0).forEach(c => c.destroy());
  const s = kb.stats;
  const perDay = kb.config.session?.new_per_day ?? 20, { streak } = s;
  const repair = streak.repair?.more_today > 0 && streak.current ? streak.repair : null;
  app.innerHTML = `
    ${pageHead('Progress', 'How ready you are, topic by topic, and what to work on next.', '<a class="btn primary" href="quiz.html?scope=all">Start daily review</a>')}
    ${issuesBanner(kb.errors)}
    <section class="card stats" aria-label="Today">
      <div class="stat"><div class="label">Streak</div><div class="value">${plural(streak.current, 'day')}</div>
        <div class="sub">Best ${streak.best}${streak.freezes ? ` · <span title="A freeze covers a missed day automatically. You earn one every ${kb.config.streak?.freeze_every ?? 7} streak days.">${plural(streak.freezes, 'freeze')} saved</span>` : ''}</div></div>
      <div class="stat"><div class="label">Today</div><div class="value">${streak.today_count} <span>of ${streak.threshold}</span></div>
        <div class="meter" role="meter" aria-label="Today's answers" aria-valuemin="0" aria-valuemax="${streak.threshold}" aria-valuenow="${Math.min(streak.today_count, streak.threshold)}"><div style="width:${Math.min(100, (streak.today_count / streak.threshold) * 100)}%"></div></div>
        <div class="sub">${repair ? `<span class="t-warn">${repair.more_today} more repairs ${dayName(repair.day)}</span>`
          : streak.today_met ? '<span class="t-good">Streak day done</span>' : `${streak.threshold - streak.today_count} more for a streak day`}</div></div>
      <div class="stat"><div class="label">Due today</div><div class="value">${s.totals.due_today}</div>
        <div class="sub">${s.totals.due_now} due now</div></div>
      <div class="stat"><div class="label">New today</div><div class="value">${s.totals.new_today ?? 0}${perDay ? ` <span>of ${perDay}</span>` : ''}</div>
        <div class="sub"><a href="quiz.html?scope=all&mix=new" title="Concepts you haven't answered a question on yet">${s.totals.not_started ?? 0} not started</a></div></div>
      <div class="stat"><div class="label">Waiting for a grade</div><div class="value">${s.totals.pending}</div>
        <div class="sub" id="pending-sub"></div></div>
    </section>

    <section class="card"><div class="card-head"><div><h2>Topics</h2><p>Select a topic to see what Claude knows about you there.</p></div>
      <div class="key-list">${LABELS.map(([k, t]) => `<span><i class="r-${k}"></i>${t}</span>`).join('')}</div></div>${topicsTable()}</section>

    <div class="grid2">
      <section class="card"><div class="card-head"><div><h2>Work on these</h2><p>Lowest average over your last 3 answers.</p></div></div><div id="weakest"></div></section>
      <section class="card"><div class="card-head"><div><h2>Accuracy</h2><p>Average score per week, final grades only.</p></div>
        <select class="small" id="acc-topic" aria-label="Topic"></select></div>
        <div class="chart-box"><canvas id="acc-chart" role="img" aria-label="Weekly accuracy; the same numbers are in the table below"></canvas></div>
        <details class="fold plain"><summary>Show as table</summary><div id="acc-table"></div></details></section>
    </div>

    <section class="card"><div class="card-head"><div><h2>Activity</h2><p>Answers and fixed misses per day over the last 12 months.</p></div></div>
      <div class="heatmap" id="heatmap"></div></section>

    ${recentCard()}

    <div class="grid2">
      <section class="card"><div class="card-head"><div><h2>Confidence</h2><p>Average score at each confidence level. Certain should be close to 100%.</p></div></div>
        <div class="chart-box" style="height:170px"><canvas id="conf-chart" role="img" aria-label="Average score by confidence"></canvas></div></section>
      <section class="card"><div class="card-head"><div><h2>Self-grading</h2><p>How your own grades compare with Claude's on written answers.</p></div></div>
        <div id="agreement"></div></section>
    </div>

    <section class="card" id="graph-card"><div class="card-head"><div><h2>Concept map</h2><p>How your concepts connect. Bigger means more answers; select one for its history.</p></div>
        <div class="key-list"><span>Recall: low <span class="recall-scale" id="recall-scale"></span> high</span><span><i style="background:var(--untested)"></i>not started</span></div></div>
      <div class="graph-tools">
        <input type="search" id="g-search" list="g-hits" placeholder="Find a concept" aria-label="Find a concept">
        <datalist id="g-hits"></datalist>
        <span class="spacer"></span>
        <button class="small ghost" id="g-out" title="Zoom out" aria-label="Zoom out">${icon('minus')}</button>
        <button class="small ghost" id="g-in" title="Zoom in" aria-label="Zoom in">${icon('plus')}</button>
        <button class="small ghost" id="g-fit" title="Fit everything in view (or double-click the background)">Fit</button>
        <button class="small ghost" id="g-shake" title="Let the layout settle again">Re-arrange</button>
        <button class="small" id="g-full" aria-pressed="false">Full screen</button>
      </div>
      <div class="graph-wrap"><div id="graph"></div><div id="node-panel"><span class="muted">Select a concept to see how you're doing on it.</span></div></div></section>`;

  app.querySelectorAll('[data-learner]').forEach(b => action(b, () => showLearner(b)));
  if (openTopic) { const b = qs(`[data-learner="${CSS.escape(openTopic)}"]`); if (b) showLearner(b).catch(() => {}); }
  pendingTile();
  heatmap();
  accuracy();
  calibration();
  weakest();
  graph();
}

/** New material by ingest over the last 30 days, with how much of it you've started. */
const sourceTitle = id => kb.sources.find(s => s.id === id)?.title ?? id;

function recentCard() {
  const groups = new Map();
  for (const c of kb.concepts) {
    const s = kb.concept_state[c.id];
    if (!s?.added || s.archived || daysBetween(kb.stats.today, dayOf(s.added)) < -30) continue;
    // One row per ingest: the same sources in any order (each source keeps its own copy of the record).
    const from = [...(s.added_from ?? [])].sort();
    const key = from.join('+');
    const g = groups.get(key) ?? groups.set(key, { source: s.added_from?.[0] ?? '', added: s.added, from, n: 0, new: 0, learning: 0, mastered: 0 }).get(key);
    g.n++; g[s.mastery]++;
    if (s.added > g.added) g.added = s.added;
  }
  const rows = [...groups.values()].sort((a, b) => b.added.localeCompare(a.added));
  if (!rows.length) return '';
  return `<section class="card"><div class="card-head"><div><h2>Recently added</h2><p>Material from the last 30 days, and how much of it you've started.</p></div></div>
    <div class="table-scroll"><table class="plain rows"><thead><tr><th>Source</th><th class="opt">Added</th><th class="num">Not started</th><th class="num opt">Learning</th><th class="num opt">Mastered</th><th></th></tr></thead><tbody>
    ${rows.map(g => `<tr><td>${h(g.from.map(sourceTitle).join(' + ') || 'Hand-written')}</td><td class="nowrap muted opt">${h(relativeDay(g.added, kb.stats.today))}</td>
      <td class="num">${g.new ? `<b>${g.new}</b>` : 0}</td><td class="num opt">${g.learning}</td><td class="num opt">${g.mastered}</td>
      <td class="num">${g.new && g.source ? `<a href="quiz.html?scope=${encodeURIComponent('source:' + g.source)}&mix=new" class="btn small">Learn</a>` : ''}</td></tr>`).join('')}
    </tbody></table></div></section>`;
}

// Readiness, best first (core/replay.js `label`).
const LABELS = [['ready', 'Interview-ready'], ['solid', 'Solid'], ['rusty', 'Rusty'], ['gap', 'Gap'], ['new', 'New']];

function readyBar(labels) {
  const parts = LABELS.filter(([k]) => labels?.[k]);
  const text = parts.map(([k, t]) => `${labels[k]} ${t.toLowerCase()}`).join(', ');
  return `<div class="ready-bar" role="img" aria-label="${text}" title="${text}">${parts.map(([k]) => `<i class="r-${k}" style="flex:${labels[k]}"></i>`).join('')}</div>`;
}

/** The file Claude reads about this topic, under its row, so you can check what it believes about you. */
async function showLearner(button) {
  const topic = button.dataset.learner, wasOpen = button.getAttribute('aria-expanded') === 'true';
  app.querySelectorAll('.topics tr.detail').forEach(r => r.remove());
  app.querySelectorAll('[data-learner]').forEach(b => b.setAttribute('aria-expanded', 'false'));
  openTopic = wasOpen ? null : topic;
  if (wasOpen) return;
  const { text } = await api.learner(topic);
  if (openTopic !== topic || !button.isConnected) return; // another topic was opened meanwhile
  button.setAttribute('aria-expanded', 'true');
  button.closest('tr').insertAdjacentHTML('afterend', `<tr class="detail"><td colspan="6"><div class="panel learner-file prose small">${renderMarkdown(text).html}</div></td></tr>`);
}

function topicsTable() {
  const rows = Object.entries(kb.stats.topics).sort(([a, x], [b, y]) => !!x.archived - !!y.archived || a.localeCompare(b));
  if (!rows.length) return '<p class="empty">Nothing here yet. <a href="library.html">Add a source</a> to get your first topic.</p>';
  return `<div class="table-scroll"><table class="plain rows topics"><thead><tr><th>Topic</th><th>Readiness</th><th class="num opt" title="Concepts you've answered at least one question on">Started</th><th class="num opt" title="Average predicted recall of the concepts you've started">Recall</th><th class="num opt">Due today</th><th></th></tr></thead><tbody>
    ${rows.map(([t, s]) => `<tr class="${s.archived ? 'muted' : ''}"><td><button class="link" data-learner="${h(t)}" aria-expanded="false">${h(topicName(t))}</button><span class="sub">${h(topicArea(t))}</span>${s.archived ? ' <span class="chip">archived</span>' : s.priority !== 'normal' ? ` <span class="chip">${h(s.priority)} priority</span>` : ''}</td>
      <td>${readyBar(s.labels)}</td><td class="num opt">${s.started ?? s.concepts - s.new} <span class="muted">of ${s.concepts}</span></td><td class="num opt">${pct(s.recall_avg)}</td><td class="num opt">${s.due_today || '<span class="muted">0</span>'}</td>
      <td class="num"><a class="btn small" href="quiz.html?scope=${encodeURIComponent('topic:' + t)}" aria-label="Quiz ${h(topicName(t))}">Quiz</a></td></tr>`).join('')}
  </tbody></table></div>`;
}

function pendingTile() {
  const el = qs('#pending-sub');
  if (!el) return;
  const grading = activeJobs().some(j => j.kind === 'review') || kb.jobs.some(j => j.kind === 'review');
  if (!kb.stats.totals.pending) { el.textContent = 'All graded'; return; }
  el.innerHTML = grading ? '<span class="spinner"></span> Claude is grading…'
    : '<button class="link" id="grade-now">Grade now</button>';
  const b = el.querySelector('#grade-now');
  if (b) action(b, async () => { await api.review(); toast('Grading started.'); el.innerHTML = '<span class="spinner"></span> Claude is grading…'; });
}

// ------------------------------------------------------------ tooltip

function showTip(e, html) {
  tip.innerHTML = html;
  tip.classList.remove('hidden');
  const r = tip.getBoundingClientRect();
  let x = e.clientX + 12, y = e.clientY - r.height - 10;
  if (x + r.width > innerWidth - 8) x = e.clientX - r.width - 12;
  if (y < 8) y = e.clientY + 16;
  tip.style.left = `${x}px`; tip.style.top = `${y}px`;
}
const hideTip = () => tip.classList.add('hidden');

// ------------------------------------------------------------ activity heatmap

function heatmap() {
  const days = kb.stats.days, today = kb.stats.today, th = kb.stats.streak.threshold;
  const cell = 11, gap = 3, step = cell + gap;
  // Start on the Monday 52 weeks before this week's Monday.
  const dow = (new Date(today + 'T00:00:00Z').getUTCDay() + 6) % 7;
  const first = addDays(today, -dow - 52 * 7);
  const bucket = n => (n === 0 ? null : n < th / 2 ? 0 : n < th ? 1 : n < th * 2 ? 3 : 5);
  const seq = i => `var(--seq-${i})`;
  // Outline days the streak rules changed: made up, covered by a freeze, or still repairable.
  const status = kb.stats.streak.status ?? {};
  const ring = { repaired: 'stroke="var(--good)" stroke-width="1.5"', frozen: 'stroke="var(--s1)" stroke-width="1.5" stroke-dasharray="2 1.5"', pending: 'stroke="var(--warn)" stroke-width="1.5"' };
  const STATUS_TEXT = { repaired: 'missed, then repaired', frozen: 'covered by a streak freeze', pending: 'missed, can still be repaired', missed: 'streak broken', met: 'streak day' };
  let rects = '', months = '', lastMonth = '';
  for (let d = first, i = 0; d <= today; d = addDays(d, 1), i++) {
    const col = Math.floor(i / 7), row = i % 7;
    const n = dayCount(days[d]), b = bucket(n);
    rects += `<rect x="${col * step + 28}" y="${row * step + 16}" width="${cell}" height="${cell}" rx="2"
      fill="${b == null ? 'var(--empty)' : seq(b)}" ${ring[status[d]] ?? ''} data-d="${d}" data-n="${n}"/>`;
    const m = d.slice(0, 7);
    if (row === 0 && m !== lastMonth) {
      lastMonth = m;
      months += `<text x="${col * step + 28}" y="10" font-size="10" fill="var(--muted)">${new Date(d + 'T00:00:00Z').toLocaleString(undefined, { month: 'short', timeZone: 'UTC' })}</text>`;
    }
  }
  const labels = ['Mon', '', 'Wed', '', 'Fri', '', ''].map((l, r) => l ? `<text x="0" y="${r * step + 25}" font-size="10" fill="var(--muted)">${l}</text>` : '').join('');
  qs('#heatmap').innerHTML = `<svg viewBox="0 0 ${53 * step + 26} ${7 * step + 16}" role="img" aria-label="Activity heatmap">${months}${labels}${rects}</svg>
    <div class="heat-legend"><span>0 <i style="background:var(--empty)"></i><i style="background:${seq(0)}"></i><i style="background:${seq(1)}"></i><i style="background:${seq(3)}"></i><i style="background:${seq(5)}"></i> ${th * 2}+</span>
      <span>${th} makes a streak day</span><span class="spacer"></span>
      <span><i style="border:1.5px solid var(--good)"></i> repaired</span><span><i style="border:1.5px dashed var(--s1)"></i> freeze used</span><span><i style="border:1.5px solid var(--warn)"></i> can still be repaired</span></div>`;
  const svg = qs('#heatmap svg');
  svg.addEventListener('mousemove', e => {
    const r = e.target.closest('rect');
    if (!r) return hideTip();
    const d = r.dataset.d, n = Number(r.dataset.n), info = days[d];
    const date = new Date(d + 'T00:00:00Z').toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
    showTip(e, `<b>${info?.attempts ?? 0} answered${info?.fixes ? `, ${info.fixes} fixed` : ''}</b> · ${date}${status[d] && status[d] !== 'met' ? `<br>${STATUS_TEXT[status[d]] ?? ''}` : ''}${info?.final ? `<br><span class="muted">${pct(info.score_sum / info.final)} accuracy${info.pending ? `, ${info.pending} pending` : ''}</span>` : ''}`);
  });
  svg.addEventListener('mouseleave', hideTip);
  qs('#heatmap').scrollLeft = 99999;
}

// ------------------------------------------------------------ accuracy

function chartDefaults() {
  Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
  Chart.defaults.color = css('--muted');
  Chart.defaults.borderColor = css('--line');
}

let accTopic = ''; // '' is every topic together

/** One line: all topics, or the one chosen. Eight lines at once told nobody anything. */
function accuracy() {
  chartDefaults();
  const acc = kb.stats.accuracy, withData = Object.keys(acc).sort(), select = qs('#acc-topic');
  if (!withData.includes(accTopic)) accTopic = '';
  select.innerHTML = `<option value="">All topics</option>${withData.map(t => `<option value="${h(t)}"${t === accTopic ? ' selected' : ''}>${h(topicName(t))}</option>`).join('')}`;
  const weeks = [...new Set(Array.from({ length: 16 }, (_, i) => isoWeek(addDays(kb.stats.today, -7 * (15 - i)))))];
  const label = w => `Week ${Number(w.split('-W')[1])}`;
  const box = qs('#acc-chart').parentElement;
  let chart = null;
  const draw = () => {
    const values = weeks.map(w => {
      const x = (accTopic ? [accTopic] : withData).map(t => acc[t][w]).filter(Boolean);
      const n = x.reduce((a, v) => a + v.n, 0);
      return n ? { y: x.reduce((a, v) => a + v.score_sum, 0) / n, n } : null;
    });
    if (chart) { charts.splice(charts.indexOf(chart), 1); chart.destroy(); }
    box.innerHTML = '<canvas id="acc-chart" role="img" aria-label="Weekly accuracy; the same numbers are in the table below"></canvas>';
    chart = null;
    qs('#acc-table').innerHTML = `<table class="plain small"><thead><tr><th>Week</th><th class="num">Score</th><th class="num">Answers</th></tr></thead><tbody>
      ${weeks.map((w, i) => (values[i] ? `<tr><td>${label(w)}</td><td class="num">${pct(values[i].y)}</td><td class="num">${values[i].n}</td></tr>` : '')).join('')}</tbody></table>`;
    if (!values.some(Boolean)) { box.innerHTML = '<p class="empty">No graded answers in the last 16 weeks.</p>'; return; }
    charts.push(chart = new Chart(qs('#acc-chart'), {
      type: 'line',
      data: { labels: weeks.map(label), datasets: [{ data: values.map(v => v?.y ?? null), borderColor: css('--s1'), backgroundColor: css('--s1'), borderWidth: 2, pointRadius: 4, pointHoverRadius: 6, pointBorderColor: css('--surface'), pointBorderWidth: 2, spanGaps: true }] },
      options: {
        maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
        scales: {
          y: { min: 0, max: 1, ticks: { callback: v => `${Math.round(v * 100)}%`, stepSize: 0.25 }, grid: { color: css('--line') }, border: { display: false } },
          x: { grid: { display: false }, border: { color: css('--line-strong') }, ticks: { maxRotation: 0, autoSkipPadding: 16 } },
        },
        plugins: { legend: { display: false }, tooltip: { displayColors: false, callbacks: { label: c => `${pct(c.raw)} over ${plural(values[c.dataIndex].n, 'answer')}` } } },
      },
    }));
  };
  select.onchange = () => { accTopic = select.value; draw(); };
  draw();
}

// ------------------------------------------------------------ calibration

function calibration() {
  const ag = kb.stats.calibration.agreement;
  const rows = Object.entries(ag).sort(([a], [b]) => a.localeCompare(b));
  qs('#agreement').innerHTML = rows.length ? `<div class="table-scroll"><table class="plain"><thead><tr><th>Topic</th><th class="num" title="Answers Claude has graded">Answers</th><th class="num">Agreed</th><th class="num" title="Your average self-grade">You</th><th class="num" title="Claude's average grade">Claude</th></tr></thead><tbody>
    ${rows.map(([t, a]) => {
      const bias = (a.self_sum - a.claude_sum) / a.n;
      return `<tr><td>${h(topicName(t))}${Math.abs(bias) >= 0.1 ? `<div class="sub t-warn">${bias > 0 ? 'You grade yourself high' : 'You grade yourself low'}</div>` : ''}</td><td class="num">${a.n}</td><td class="num">${pct(a.agree / a.n)}</td>
        <td class="num">${pct(a.self_sum / a.n)}</td><td class="num">${pct(a.claude_sum / a.n)}</td></tr>`;
    }).join('')}</tbody></table></div>`
    : '<p class="empty">Nothing to compare yet. Claude grades your written answers while you study.</p>';

  const conf = kb.stats.calibration.confidence;
  const labels = ['Guessing', 'Fairly sure', 'Certain'];
  const vals = [1, 2, 3].map(c => conf[c].n ? conf[c].score_sum / conf[c].n : null);
  if (vals.every(v => v == null)) { qs('#conf-chart').parentElement.innerHTML = '<p class="empty">No graded answers yet.</p>'; return; }
  charts.push(new Chart(qs('#conf-chart'), {
    type: 'bar',
    data: { labels: labels.map((l, i) => `${l} (${conf[i + 1].n})`), datasets: [{ label: 'Average score', data: vals, backgroundColor: css('--s1'), borderRadius: 4, borderSkipped: 'start', maxBarThickness: 28 }] },
    options: {
      indexAxis: 'y', maintainAspectRatio: false,
      scales: { x: { min: 0, max: 1, ticks: { callback: v => `${Math.round(v * 100)}%`, stepSize: 0.25 }, grid: { color: css('--line') }, border: { display: false } },
                y: { grid: { display: false }, border: { color: css('--line-strong') } } },
      plugins: { legend: { display: false }, tooltip: { callbacks: { label: c => ` ${pct(c.raw)} average score` } } },
    },
  }));
}

// ------------------------------------------------------------ weakest

function weakest() {
  // Ranked by how you've actually done, not by recall: recall mostly reflects time since the last
  // review, so it would list whatever you studied longest ago.
  const list = kb.concepts.map(c => ({ c, s: kb.state.concepts[c.id] }))
    .filter(x => x.s.attempts > 0 && !x.s.archived && (x.s.recent_score < 1 || x.s.lapses > 0))
    .sort((a, b) => (a.s.recent_score - b.s.recent_score) || (b.s.lapses - a.s.lapses) || ((b.s.difficulty ?? 0) - (a.s.difficulty ?? 0))).slice(0, 6);
  qs('#weakest').innerHTML = list.length ? `<div class="table-scroll"><table class="plain rows"><tbody>
    ${list.map(({ c, s }) => `<tr><td><a href="${noteHref(c.note)}">${h(c.title)}</a><div class="sub">${h(topicName(c.topic))} · ${plural(s.attempts, 'try', 'tries')}${s.lapses ? `, forgotten ${s.lapses === 1 ? 'once' : `${s.lapses} times`}` : ''}</div></td>
      <td class="num" title="Average score over your last 3 answers">${pct(s.recent_score)}</td>
      <td class="num"><a class="btn small" href="quiz.html?scope=${encodeURIComponent('concept:' + c.id)}" aria-label="Quiz ${h(c.title)}">Quiz</a></td></tr>`).join('')}
  </tbody></table></div>` : '<p class="empty">Nothing to work on: every concept you\'ve answered recently was right.</p>';
}

function dueLabel(s) {
  if (!s.due) return '–';
  const d = daysBetween(kb.stats.today, s.due.slice(0, 10));
  return d < 0 ? `<span class="chip bad">${-d}d overdue</span>` : d === 0 ? '<span class="chip pending">today</span>' : `in ${d}d`;
}

// ------------------------------------------------------------ concept graph

let gv = null, selectedId = null;

function graph() {
  gv?.destroy();
  const ramp = [0, 1, 2, 3, 4, 5].map(i => css(`--seq-${i}`));
  qs('#recall-scale').style.background = `linear-gradient(90deg, ${ramp.join(',')})`;
  const recallColor = r => ramp[Math.min(5, Math.floor(r * 6))];
  const topics = [...new Set(kb.concepts.map(c => c.topic))].sort();
  const ids = new Set(kb.concepts.map(c => c.id));
  const links = [], seen = new Set();
  for (const c of kb.concepts) for (const r of c.related) {
    const t = kb.index.resolve(r);
    if (!t || !ids.has(t) || t === c.id) continue;
    const key = [c.id, t].sort().join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ source: c.id, target: t });
  }
  const host = qs('#graph');
  if (!kb.concepts.length) { host.innerHTML = '<p class="empty panel">No concepts yet.</p>'; return; }
  gv = forceGraph(host, {
    nodes: kb.concepts.map(c => {
      const s = kb.state.concepts[c.id];
      return { id: c.id, label: c.title, group: topicName(c.topic),
        color: s.attempts ? recallColor(s.recall ?? 0) : css('--untested'),
        size: 5 + 2.2 * Math.sqrt(Math.min(s.attempts, 50)) };
    }),
    links,
    groups: Object.fromEntries(topics.map((t, i) => [topicName(t), css(`--s${(i % 8) + 1}`)])),
    theme: { ink: css('--ink'), muted: css('--muted'), line: css('--line-strong'), accent: css('--accent'), surface: css('--surface') },
    onSelect: id => {
      selectedId = id;
      if (id) nodePanel(id);
      else qs('#node-panel').innerHTML = '<span class="muted">Select a concept to see how you\'re doing on it.</span>';
    },
    onHover: (n, e) => {
      if (!n) return hideTip();
      const s = kb.state.concepts[n.id];
      showTip(e, `<b>${h(n.label)}</b><br><span class="muted">${h(n.group)}</span><br>${s.attempts ? `Recall ${pct(s.recall)} · ${s.attempts} answer${s.attempts > 1 ? 's' : ''}` : 'Not started'}`);
    },
  });
  if (selectedId && ids.has(selectedId)) { gv.select(selectedId); nodePanel(selectedId); }

  qs('#g-in').onclick = () => gv.zoomIn();
  qs('#g-out').onclick = () => gv.zoomOut();
  qs('#g-fit').onclick = () => gv.fit();
  qs('#g-shake').onclick = () => gv.reheat();
  const card = qs('#graph-card'), full = qs('#g-full');
  const setFull = on => {
    card.classList.toggle('graph-full', on);
    full.textContent = on ? 'Exit full screen' : 'Full screen';
    full.setAttribute('aria-pressed', on);
    document.body.style.overflow = on ? 'hidden' : '';
    setTimeout(() => gv.fit(), 60);
  };
  full.onclick = () => setFull(!card.classList.contains('graph-full'));
  card.onkeydown = e => { if (e.key === 'Escape' && card.classList.contains('graph-full')) setFull(false); };
  const search = qs('#g-search'), hits = qs('#g-hits');
  search.oninput = () => {
    const found = gv.search(search.value);
    hits.innerHTML = found.slice(0, 8).map(id => `<option value="${h(kb.index.byId.get(id).title)}"></option>`).join('');
  };
  search.onkeydown = e => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const q = search.value.trim().toLowerCase();
    const found = gv.search(q);
    const exact = found.find(id => kb.index.byId.get(id).title.toLowerCase() === q);
    if (exact ?? found[0]) gv.focus(exact ?? found[0]);
    else toast('No concept matches that.');
  };
}

const qCache = new Map();
async function nodePanel(id) {
  const c = kb.index.byId.get(id), s = kb.state.concepts[id];
  const ratingName = ['', 'Again', 'Hard', 'Good', 'Easy'];
  const want = [...new Set(s.history.map(x => x.question_id))].filter(q => !qCache.has(q));
  if (want.length) { try { for (const q of (await api.questions(want)).questions) qCache.set(q.id, q); } catch { /* titles are optional */ } }
  const qText = qid => { const q = qCache.get(qid); return q ? (q.type === 'cloze' ? q.text : q.prompt) : qid; };
  qs('#node-panel').innerHTML = `
    <h3>${h(c.title)}</h3><p class="small muted" title="${h(c.id)}">${h(topicName(c.topic))}</p>
    <table class="plain small"><tbody>
      <tr><td>Recall</td><td class="num">${pct(s.recall)}</td></tr>
      <tr><td>Status</td><td class="num">${h({ new: 'New', learning: 'Learning', mastered: 'Mastered' }[s.mastery])}</td></tr>
      <tr><td>Due</td><td class="num">${dueLabel(s)}</td></tr>
      <tr title="How long until your recall is expected to drop to 90%"><td>Holds for about</td><td class="num">${s.stability == null ? '–' : `${s.stability.toFixed(1)} days`}</td></tr>
      <tr><td>Answers</td><td class="num">${s.attempts}${s.lapses ? `, forgotten ${s.lapses}×` : ''}</td></tr>
    </tbody></table>
    <div class="row mt"><a class="btn primary small" href="quiz.html?scope=${encodeURIComponent('concept:' + id)}">Quiz with neighbours</a>
      <a class="btn small" href="${noteHref(c.note)}">Note</a>
      <button class="small ghost" id="archive-concept">${s.archived ? 'Unarchive' : 'I know this'}</button></div>
    ${s.archived ? '<p class="small muted">Archived: not asked in sessions unless you quiz it directly.</p>' : ''}
    ${s.history.length ? `<div class="section-label">History</div><table class="plain small"><tbody>
      ${s.history.slice().reverse().slice(0, 15).map(x => `<tr><td>${x.ts.slice(0, 10)}</td>
        <td title="${h(qText(x.question_id))}">${pct(x.score)}${x.status === 'pending' ? ' <span class="chip pending">pending</span>' : ''}</td><td>${ratingName[x.rating]}</td></tr>`).join('')}
    </tbody></table>` : '<p class="small muted">Not tested yet.</p>'}`;
  const b = qs('#archive-concept');
  if (b) action(b, async () => {
    await api.focus({ concept: id, archived: !s.archived });
    toast(s.archived ? `“${h(c.title)}” is back in your sessions.` : `Archived “${h(c.title)}”.`);
  });
}
