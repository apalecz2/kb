import { issuesBanner, escapeHtml as h, pct, noteHref, action, toast, activeJobs, dayName, streakRepairBanner, relativeDay, plural } from './common.js';
import { api } from './api.js';
import { addDays, isoWeek, daysBetween, dayCount, dayOf } from '/core/util.js';
import { conceptIndex } from '/core/schema.js';
import { renderMarkdown } from '/core/markdown.js';
import { forceGraph } from './graphview.js';

const tip = Object.assign(document.createElement('div'), { id: 'tooltip', className: 'hidden' });
let kb, app;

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

const css = name => getComputedStyle(app).getPropertyValue(name).trim();
const qs = s => app.querySelector(s);
const charts = [];

function render() {
  charts.splice(0).forEach(c => c.destroy());
  const s = kb.stats;
  app.innerHTML = `
    ${issuesBanner(kb.errors)}
    ${streakRepairBanner(s.streak)}
    <div class="tiles">
      <div class="tile"><div class="label">Streak</div><div class="value">${s.streak.current} day${s.streak.current === 1 ? '' : 's'}</div>
        <div class="sub">Best ${s.streak.best}${s.streak.freezes ? ` · <span title="A freeze covers a missed day automatically. You earn one every ${kb.config.streak?.freeze_every ?? 7} streak days.">❄ ${s.streak.freezes} freeze${s.streak.freezes === 1 ? '' : 's'}</span>` : ''}</div></div>
      <div class="tile"><div class="label">Today</div><div class="value">${s.streak.today_count} <span class="muted" style="font-size:1rem;font-weight:400">/ ${s.streak.threshold}</span></div>
        <div class="meter" role="meter" aria-valuemin="0" aria-valuemax="${s.streak.threshold}" aria-valuenow="${s.streak.today_count}"><div style="width:${Math.min(100, (s.streak.today_count / s.streak.threshold) * 100)}%"></div></div>
        <div class="sub" style="margin-top:4px">${s.streak.repair && s.streak.repair.more_today > 0
          ? `<span style="color:var(--warn)">🔧 ${s.streak.repair.more_today} more to repair ${dayName(s.streak.repair.day)}</span>`
          : s.streak.today_met ? '✓ Streak day done' : `${s.streak.threshold - s.streak.today_count} more to keep the streak`}</div></div>
      <div class="tile"><div class="label">Due today</div><div class="value">${s.totals.due_today}</div>
        <div class="sub">${s.totals.due_now} due now · <a href="quiz.html?scope=all">quiz</a></div></div>
      <div class="tile"><div class="label">New concepts today</div><div class="value">${s.totals.new_today ?? 0}${kb.config.session?.new_per_day ?? 20 ? ` <span class="muted" style="font-size:1rem;font-weight:400">/ ${kb.config.session?.new_per_day ?? 20}</span>` : ''}</div>
        <div class="sub" title="Concepts you haven't answered a question on yet (archived ones excluded)">${s.totals.not_started ?? 0} not started · <a href="quiz.html?scope=all&mix=new">learn new</a></div></div>
      <div class="tile"><div class="label">Pending reviews</div><div class="value">${s.totals.pending}</div>
        <div class="sub" id="pending-sub"></div></div>
    </div>

    <section class="card"><h2>Topics</h2><p class="desc">${LABELS.map(([k, t]) => `<span class="ready-key"><i class="r-${k}"></i>${t}</span>`).join('')}</p>${dueTable()}<div id="learner"></div></section>
    ${recentCard()}

    <section class="card"><h2>Activity</h2><p class="desc">Answers and fixed misses per day, last 12 months</p>
      <div class="heatmap" id="heatmap"></div></section>

    <div class="grid2">
      <section class="card"><h2>Accuracy</h2><p class="desc" id="acc-desc">Weekly average score per topic, final grades only</p>
        <div class="chart-box"><canvas id="acc-chart" aria-label="Weekly accuracy by topic"></canvas></div>
        <details class="table-view"><summary>Show as table</summary><div id="acc-table"></div></details></section>
      <section class="card"><h2>Topic mastery</h2><p class="desc">How much of each topic you've started, and how much is learning or mastered (stability ≥ ${kb.config.mastered_stability_days ?? 21} days). Recall is the average predicted recall of started concepts only, so read it with Started.</p>
        <div id="mastery"></div></section>
    </div>

    <div class="grid2">
      <section class="card"><h2>Calibration</h2><p class="desc">How often your self-grade matched Claude's, by topic</p>
        <div id="agreement"></div>
        <p class="desc" style="margin:16px 0 6px">Average score at each confidence level</p>
        <div class="chart-box" style="height:170px"><canvas id="conf-chart" aria-label="Accuracy by confidence"></canvas></div></section>
      <section class="card"><h2>Struggling concepts</h2><p class="desc">Lowest average over your last 3 answers, then most forgotten. Unlike recall, this doesn't just mean you studied it a while ago.</p>
        <div id="weakest"></div></section>
    </div>

    <section class="card" id="graph-card" style="margin-top:16px"><h2>Concept graph</h2>
      <p class="desc">Colour is recall, size is attempts, grey is untested, shaded areas are topics.
        <span style="margin-left:8px;white-space:nowrap">low <span class="recall-scale" id="recall-scale"></span> high</span>
        <span class="key" style="margin-left:10px"><i style="background:var(--untested)"></i>untested</span></p>
      <div class="graph-tools">
        <input type="search" id="g-search" list="g-hits" placeholder="Find a concept…" aria-label="Find a concept">
        <datalist id="g-hits"></datalist>
        <span class="spacer"></span>
        <button class="small" id="g-out" title="Zoom out (−)" aria-label="Zoom out">−</button>
        <button class="small" id="g-in" title="Zoom in (+)" aria-label="Zoom in">+</button>
        <button class="small" id="g-fit" title="Fit everything in view (0, or double-click the background)">Fit</button>
        <button class="small" id="g-shake" title="Let the layout settle again">Re-settle</button>
        <button class="small" id="g-full" aria-pressed="false">Full screen</button>
      </div>
      <div class="graph-wrap"><div id="graph"></div><div id="node-panel" class="muted">Select a concept.</div></div>
      <p class="small muted" style="margin:8px 0 0">Scroll or pinch to zoom · drag the background to pan · drag a concept to move it · click a concept for its history · double-click to centre</p></section>`;

  app.querySelectorAll('[data-learner]').forEach(b => action(b, () => showLearner(b.dataset.learner)));
  pendingTile();
  heatmap();
  accuracy();
  mastery();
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
  return `<section class="card"><h2>Recently added</h2>
    <p class="desc small muted">Concepts from sources ingested in the last 30 days, and how many you've started.</p>
    <div class="table-scroll"><table class="plain fit"><thead><tr><th>Source</th><th>Added</th><th class="num">Not started</th><th class="num">Learning</th><th class="num">Mastered</th><th></th></tr></thead><tbody>
    ${rows.map(g => `<tr><td>${h(g.from.map(sourceTitle).join(' + ') || 'Hand-written')}</td><td class="nowrap small">${h(relativeDay(g.added, kb.stats.today))}</td>
      <td class="num">${g.new ? `<b>${g.new}</b>` : 0}</td><td class="num">${g.learning}</td><td class="num">${g.mastered}</td>
      <td class="num">${g.new && g.source ? `<a href="quiz.html?scope=${encodeURIComponent('source:' + g.source)}&mix=new">learn</a>` : ''}</td></tr>`).join('')}
    </tbody></table></div></section>`;
}

// Readiness, best first (core/replay.js `label`).
const LABELS = [['ready', 'interview-ready'], ['solid', 'solid'], ['rusty', 'rusty'], ['gap', 'gap'], ['new', 'new']];

function readyBar(labels) {
  const parts = LABELS.filter(([k]) => labels?.[k]);
  const text = parts.map(([k, t]) => `${labels[k]} ${t}`).join(', ');
  return `<div class="ready-bar" role="img" aria-label="${text}" title="${text}">${parts.map(([k]) => `<i class="r-${k}" style="flex:${labels[k]}"></i>`).join('')}</div>`;
}

/** The file Claude reads about this topic, so you can check what it believes about you. */
async function showLearner(topic) {
  const { text } = await api.learner(topic);
  const box = qs('#learner');
  box.innerHTML = `<div class="row"><h3>What Claude knows about you here</h3><span class="spacer"></span><button class="ghost small" id="learner-close">Close</button></div>
    <div class="learner-file small">${renderMarkdown(text).html}</div>`;
  box.querySelector('#learner-close').addEventListener('click', () => { box.innerHTML = ''; });
  box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function dueTable() {
  const rows = Object.entries(kb.stats.topics).filter(([, s]) => !s.archived).sort(([a], [b]) => a.localeCompare(b));
  if (!rows.length) return '<p class="muted">Nothing to quiz yet.</p>';
  return `<div class="table-scroll"><table class="plain"><thead><tr><th>Topic</th><th>Readiness</th><th class="num">Due today</th><th class="num" title="Questions that can be asked now">Questions</th><th></th></tr></thead><tbody>
    ${rows.map(([t, s]) => `<tr><td><button class="link" data-learner="${h(t)}" title="What Claude knows about you here">${h(t)}</button>${s.priority !== 'normal' ? ` <span class="chip">${h(s.priority)}</span>` : ''}</td><td>${readyBar(s.labels)}</td><td class="num">${s.due_today}</td>
      <td class="num">${kb.supply[t]?.ready ?? 0}</td><td class="num"><a href="quiz.html?scope=${encodeURIComponent('topic:' + t)}">quiz</a></td></tr>`).join('')}
  </tbody></table></div>`;
}

function pendingTile() {
  const el = qs('#pending-sub');
  if (!el) return;
  const grading = activeJobs().some(j => j.kind === 'review') || kb.jobs.some(j => j.kind === 'review');
  if (!kb.stats.totals.pending) { el.textContent = 'All graded'; return; }
  el.innerHTML = grading ? '<span class="spinner" style="display:inline-block;vertical-align:middle"></span> Claude is grading…'
    : '<button class="ghost small" id="grade-now" style="padding:0">Grade now</button>';
  const b = el.querySelector('#grade-now');
  if (b) action(b, async () => { await api.review(); toast('Grading started.'); el.innerHTML = '<span class="spinner" style="display:inline-block;vertical-align:middle"></span> Claude is grading…'; });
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
  const width = 53 * step + 28 + 24;
  qs('#heatmap').innerHTML = `<svg width="${width}" height="${7 * step + 16}" role="img" aria-label="Activity heatmap">${months}${labels}${rects}</svg>
    <div class="heat-legend">0 <i style="background:var(--empty)"></i><i style="background:${seq(0)}"></i><i style="background:${seq(1)}"></i>
      <i style="background:${seq(3)}"></i><i style="background:${seq(5)}"></i> ${th * 2}+ <span style="margin-left:8px">streak day = ${th}+</span>
      <span style="margin-left:10px"><i style="border:1.5px solid var(--good)"></i> repaired <i style="border:1.5px dashed var(--s1)"></i> freeze <i style="border:1.5px solid var(--warn)"></i> repairable</span></div>`;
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
  Chart.defaults.color = css('--muted') || getComputedStyle(document.body).getPropertyValue('--muted');
  Chart.defaults.borderColor = css('--grid');
}

function accuracy() {
  chartDefaults();
  const acc = kb.stats.accuracy;
  const allTopics = [...new Set(kb.concepts.map(c => c.topic))].sort();
  let groups = Object.fromEntries(allTopics.map(t => [t, [t]]));
  const withData = allTopics.filter(t => acc[t]);
  if (withData.length > 8) {
    // Too many series to tell apart: fold into top-level areas.
    groups = {};
    for (const t of allTopics) (groups[t.split('/')[0]] ??= []).push(t);
    qs('#acc-desc').textContent = 'Weekly average score per area (topics grouped by first path segment), final grades only';
  }
  const series = Object.keys(groups).sort();
  // Last 16 weeks.
  const weeks = [];
  for (let i = 15; i >= 0; i--) weeks.push(isoWeek(addDays(kb.stats.today, -7 * i)));
  const uniqWeeks = [...new Set(weeks)];
  const value = (name, w) => {
    let n = 0, sum = 0;
    for (const t of groups[name]) { const x = acc[t]?.[w]; if (x) { n += x.n; sum += x.score_sum; } }
    return n ? { y: sum / n, n } : null;
  };
  const shown = series.filter(s => uniqWeeks.some(w => value(s, w))).slice(0, 8);
  const ctx = qs('#acc-chart');
  if (!shown.length) { ctx.parentElement.innerHTML = '<p class="muted">No graded attempts in the last 16 weeks.</p>'; qs('#acc-table').innerHTML = ''; return; }
  // Colour follows the entity: slot by position in the full sorted series list.
  const color = s => css(`--s${(series.indexOf(s) % 8) + 1}`);
  const data = {
    labels: uniqWeeks.map(w => w.replace(/^\d{4}-/, '')),
    datasets: shown.map(s => ({
      label: s, data: uniqWeeks.map(w => value(s, w)?.y ?? null),
      counts: uniqWeeks.map(w => value(s, w)?.n ?? 0),
      borderColor: color(s), backgroundColor: color(s), borderWidth: 2, pointRadius: 4, pointHoverRadius: 6,
      pointBorderColor: css('--surface') || '#fff', pointBorderWidth: 2, spanGaps: false, tension: 0,
    })),
  };
  charts.push(new Chart(ctx, {
    type: 'line', data,
    options: {
      maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
      scales: {
        y: { min: 0, max: 1, ticks: { callback: v => `${Math.round(v * 100)}%`, stepSize: 0.25 }, grid: { color: css('--grid') }, border: { display: false } },
        x: { grid: { display: false }, border: { color: css('--axis') } },
      },
      plugins: {
        legend: { position: 'bottom', labels: { usePointStyle: true, boxWidth: 8, boxHeight: 8 } },
        tooltip: { callbacks: { label: c => c.raw == null ? null : ` ${c.dataset.label}: ${pct(c.raw)} (${c.dataset.counts[c.dataIndex]})` } },
      },
    },
  }));
  qs('#acc-table').innerHTML = `<div class="table-scroll"><table class="plain small"><thead><tr><th>Week</th>${shown.map(s => `<th class="num">${h(s)}</th>`).join('')}</tr></thead><tbody>
    ${uniqWeeks.map(w => `<tr><td>${w}</td>${shown.map(s => { const v = value(s, w); return `<td class="num">${v ? `${pct(v.y)} <span class="muted">(${v.n})</span>` : '–'}</td>`; }).join('')}</tr>`).join('')}
  </tbody></table></div>`;
}

// ------------------------------------------------------------ mastery

function mastery() {
  const rows = Object.entries(kb.stats.topics).sort(([a], [b]) => a.localeCompare(b));
  if (!rows.length) { qs('#mastery').innerHTML = '<p class="muted">No concepts yet.</p>'; return; }
  const col = { new: 'var(--empty)', learning: 'var(--seq-1)', mastered: 'var(--seq-4)' };
  qs('#mastery').innerHTML = `
    <div style="margin-bottom:8px"><span class="key"><i style="background:${col.new};border:1px solid var(--axis)"></i>new</span>
      <span class="key"><i style="background:${col.learning}"></i>learning</span><span class="key"><i style="background:${col.mastered}"></i>mastered</span></div>
    <div class="table-scroll"><table class="plain fit"><thead><tr><th>Topic</th><th class="num" title="Concepts you've answered at least one question on">Started</th><th style="width:38%">New · learning · mastered</th><th class="num" title="Average predicted recall of started concepts">Recall</th></tr></thead><tbody>
    ${rows.map(([t, s]) => `<tr class="${s.archived ? 'muted' : ''}"><td><a href="quiz.html?scope=${encodeURIComponent('topic:' + t)}">${h(t)}</a>${s.archived ? ' <span class="chip">archived</span>' : s.priority !== 'normal' ? ` <span class="chip">${h(s.priority)}</span>` : ''}</td>
      <td class="num nowrap">${s.started ?? s.concepts - s.new}<span class="muted"> / ${s.concepts}</span></td>
      <td><div class="stackbar" title="${s.new} new, ${s.learning} learning, ${s.mastered} mastered">${['new', 'learning', 'mastered'].filter(k => s[k]).map(k =>
        `<div style="flex:${s[k]};background:${col[k]}"></div>`).join('')}</div>
        <div class="small muted" style="margin-top:2px;font-variant-numeric:tabular-nums">${s.new} · ${s.learning} · ${s.mastered}</div></td>
      <td class="num">${pct(s.recall_avg)}</td></tr>`).join('')}
    </tbody></table></div>`;
}

// ------------------------------------------------------------ calibration

function calibration() {
  const ag = kb.stats.calibration.agreement;
  const rows = Object.entries(ag).sort(([a], [b]) => a.localeCompare(b));
  qs('#agreement').innerHTML = rows.length ? `<div class="table-scroll"><table class="plain fit"><thead><tr><th>Topic</th><th class="num" title="Answers reviewed">Reviewed</th><th class="num">Agreed</th><th class="num" title="Your average self-grade">You</th><th class="num" title="Claude's average grade">Claude</th></tr></thead><tbody>
    ${rows.map(([t, a]) => {
      const bias = (a.self_sum - a.claude_sum) / a.n;
      return `<tr><td>${h(t)}${Math.abs(bias) >= 0.1 ? `<div><span class="chip pending">${bias > 0 ? 'you grade high' : 'you grade low'}</span></div>` : ''}</td><td class="num">${a.n}</td><td class="num">${pct(a.agree / a.n)}</td>
        <td class="num">${pct(a.self_sum / a.n)}</td><td class="num">${pct(a.claude_sum / a.n)}</td></tr>`;
    }).join('')}</tbody></table></div>`
    : '<p class="muted small">No reviewed answers yet. Written answers are graded by Claude after each session.</p>';

  const conf = kb.stats.calibration.confidence;
  const labels = ['Guessing', 'Fairly sure', 'Certain'];
  const vals = [1, 2, 3].map(c => conf[c].n ? conf[c].score_sum / conf[c].n : null);
  if (vals.every(v => v == null)) { qs('#conf-chart').parentElement.innerHTML = '<p class="muted small">No graded attempts yet.</p>'; return; }
  charts.push(new Chart(qs('#conf-chart'), {
    type: 'bar',
    data: { labels: labels.map((l, i) => `${l} (${conf[i + 1].n})`), datasets: [{ label: 'Average score', data: vals, backgroundColor: css('--s1'), borderRadius: 4, borderSkipped: 'start', maxBarThickness: 28 }] },
    options: {
      indexAxis: 'y', maintainAspectRatio: false,
      scales: { x: { min: 0, max: 1, ticks: { callback: v => `${Math.round(v * 100)}%`, stepSize: 0.25 }, grid: { color: css('--grid') }, border: { display: false } },
                y: { grid: { display: false }, border: { color: css('--axis') } } },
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
    .sort((a, b) => (a.s.recent_score - b.s.recent_score) || (b.s.lapses - a.s.lapses) || ((b.s.difficulty ?? 0) - (a.s.difficulty ?? 0))).slice(0, 10);
  qs('#weakest').innerHTML = list.length ? `<div class="table-scroll"><table class="plain fit"><thead><tr><th>Concept</th><th class="num" title="Average score over your last 3 answers">Recent</th><th class="num" title="Times you forgot it after having learnt it">Lapses</th><th>Due</th><th></th></tr></thead><tbody>
    ${list.map(({ c, s }) => `<tr><td><a href="${noteHref(c.note)}">${h(c.title)}</a><div class="small muted">${h(c.topic)} · ${s.attempts} tr${s.attempts === 1 ? 'y' : 'ies'} · recall ${pct(s.recall)}</div></td>
      <td class="num">${pct(s.recent_score)}</td><td class="num">${s.lapses}</td><td class="small nowrap">${dueLabel(s)}</td>
      <td class="num"><a class="btn small compact" href="quiz.html?scope=${encodeURIComponent('concept:' + c.id)}">Quiz</a></td></tr>`).join('')}
  </tbody></table></div>` : '<p class="muted small">Nothing to work on: every concept you\'ve answered recently was right.</p>';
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
  if (!kb.concepts.length) { host.innerHTML = '<p class="muted" style="padding:16px">No concepts yet.</p>'; return; }
  gv = forceGraph(host, {
    nodes: kb.concepts.map(c => {
      const s = kb.state.concepts[c.id];
      return { id: c.id, label: c.title, group: c.topic,
        color: s.attempts ? recallColor(s.recall ?? 0) : css('--untested'),
        size: 5 + 2.2 * Math.sqrt(Math.min(s.attempts, 50)) };
    }),
    links,
    groups: Object.fromEntries(topics.map((t, i) => [t, css(`--s${(i % 8) + 1}`)])),
    theme: { ink: css('--ink'), muted: css('--muted'), line: css('--line-strong'), accent: css('--accent'), surface: css('--surface') },
    onSelect: id => {
      selectedId = id;
      if (id) nodePanel(id);
      else qs('#node-panel').innerHTML = '<span class="muted">Select a concept.</span>';
    },
    onHover: (n, e) => {
      if (!n) return hideTip();
      const s = kb.state.concepts[n.id];
      showTip(e, `<b>${h(n.label)}</b><br><span class="muted">${h(n.group)}</span><br>${s.attempts ? `Recall ${pct(s.recall)} · ${s.attempts} attempt${s.attempts > 1 ? 's' : ''}` : 'Untested'}`);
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
    <h3 style="margin-bottom:2px">${h(c.title)}</h3>
    <div class="small muted" style="margin-bottom:10px">${h(c.topic)} · <code>${h(c.id)}</code></div>
    <table class="plain small"><tbody>
      <tr><td>Recall</td><td class="num">${pct(s.recall)}</td></tr>
      <tr><td>Status</td><td class="num">${s.mastery}</td></tr>
      <tr><td>Due</td><td class="num">${dueLabel(s)}</td></tr>
      <tr><td>Stability</td><td class="num">${s.stability == null ? '–' : `${s.stability.toFixed(1)} days`}</td></tr>
      <tr><td>Attempts · lapses</td><td class="num">${s.attempts} · ${s.lapses}</td></tr>
    </tbody></table>
    <div class="row" style="margin:12px 0"><a class="btn primary small" href="quiz.html?scope=${encodeURIComponent('concept:' + id)}">Quiz with neighbours</a>
      <a class="btn small" href="${noteHref(c.note)}">Note</a>
      <button class="small ghost" id="archive-concept">${s.archived ? 'Unarchive' : '✓ I know this'}</button></div>
    ${s.archived ? '<p class="small muted">Archived: not asked in sessions unless you quiz it directly.</p>' : ''}
    ${s.history.length ? `<div class="small muted" style="margin-bottom:4px">History</div><table class="plain small"><tbody>
      ${s.history.slice().reverse().slice(0, 15).map(x => `<tr><td>${x.ts.slice(0, 10)}</td>
        <td title="${h(qText(x.question_id))}">${pct(x.score)}${x.status === 'pending' ? ' <span class="chip pending">pending</span>' : ''}</td><td>${ratingName[x.rating]}</td></tr>`).join('')}
    </tbody></table>` : '<p class="small muted">Not tested yet.</p>'}`;
  const b = qs('#archive-concept');
  if (b) action(b, async () => {
    await api.focus({ concept: id, archived: !s.archived });
    toast(s.archived ? `“${h(c.title)}” is back in your sessions.` : `Archived “${h(c.title)}”.`);
  });
}
