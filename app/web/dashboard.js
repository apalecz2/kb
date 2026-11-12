import { topbar, boot, issuesBanner, escapeHtml as h, pct, noteHref, action, toast, activeJobs, dayName, streakRepairBanner } from './common.js';
import { api, on, onKbChange } from './api.js';
import { addDays, isoWeek, daysBetween } from '/core/util.js';
import { conceptIndex } from '/core/schema.js';

topbar('dashboard.html');
const tip = document.getElementById('tooltip');
let kb, app;

async function load() {
  kb = await api.kb();
  kb.index = conceptIndex(kb.concepts);
  kb.state = { concepts: kb.concept_state };
}

boot(async el => {
  app = el;
  await load();
  render();
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', render);
  onKbChange(async () => { await load(); render(); });
  on('job', j => { if (j.kind === 'review') pendingTile(); });
});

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
      <div class="tile"><div class="label">Pending reviews</div><div class="value">${s.totals.pending}</div>
        <div class="sub" id="pending-sub"></div></div>
    </div>

    <section class="card"><h2>Activity</h2><p class="desc">Questions answered per day, last 12 months</p>
      <div class="heatmap" id="heatmap"></div></section>

    <div class="grid2">
      <section class="card"><h2>Accuracy</h2><p class="desc" id="acc-desc">Weekly average score per topic, final grades only</p>
        <div class="chart-box"><canvas id="acc-chart" aria-label="Weekly accuracy by topic"></canvas></div>
        <details class="table-view"><summary>Show as table</summary><div id="acc-table"></div></details></section>
      <section class="card"><h2>Topic mastery</h2><p class="desc">Concepts new, learning and mastered (stability ≥ ${kb.config.mastered_stability_days ?? 21} days), and average recall</p>
        <div id="mastery"></div></section>
    </div>

    <div class="grid2">
      <section class="card"><h2>Calibration</h2><p class="desc">How often your self-grade matched Claude's, by topic</p>
        <div id="agreement"></div>
        <p class="desc" style="margin:16px 0 6px">Average score at each confidence level</p>
        <div class="chart-box" style="height:170px"><canvas id="conf-chart" aria-label="Accuracy by confidence"></canvas></div></section>
      <section class="card"><h2>Weakest concepts</h2><p class="desc">Lowest current recall first, then least stable</p>
        <div id="weakest"></div></section>
    </div>

    <section class="card" style="margin-top:16px"><h2>Concept graph</h2>
      <p class="desc">Colour is recall, size is attempts, grey is untested. Click a concept for its history.
        <span style="margin-left:8px">low <span class="recall-scale" id="recall-scale"></span> high</span>
        <span class="key" style="margin-left:10px"><i style="background:var(--empty);border:1px solid var(--axis)"></i>untested</span></p>
      <div class="graph-wrap"><div id="graph"></div><div id="node-panel" class="muted">Select a concept.</div></div></section>`;

  pendingTile();
  heatmap();
  accuracy();
  mastery();
  calibration();
  weakest();
  graph();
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
    const n = days[d]?.attempts ?? 0, b = bucket(n);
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
    showTip(e, `<b>${n} question${n === 1 ? '' : 's'}</b> · ${date}${status[d] && status[d] !== 'met' ? `<br>${STATUS_TEXT[status[d]] ?? ''}` : ''}${info?.final ? `<br><span class="muted">${pct(info.score_sum / info.final)} accuracy${info.pending ? `, ${info.pending} pending` : ''}</span>` : ''}`);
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
  qs('#acc-table').innerHTML = `<table class="plain small"><thead><tr><th>Week</th>${shown.map(s => `<th class="num">${h(s)}</th>`).join('')}</tr></thead><tbody>
    ${uniqWeeks.map(w => `<tr><td>${w}</td>${shown.map(s => { const v = value(s, w); return `<td class="num">${v ? `${pct(v.y)} <span class="muted">(${v.n})</span>` : '–'}</td>`; }).join('')}</tr>`).join('')}
  </tbody></table>`;
}

// ------------------------------------------------------------ mastery

function mastery() {
  const rows = Object.entries(kb.stats.topics).sort(([a], [b]) => a.localeCompare(b));
  if (!rows.length) { qs('#mastery').innerHTML = '<p class="muted">No concepts yet.</p>'; return; }
  const col = { new: 'var(--empty)', learning: 'var(--seq-1)', mastered: 'var(--seq-4)' };
  qs('#mastery').innerHTML = `
    <div style="margin-bottom:8px"><span class="key"><i style="background:${col.new};border:1px solid var(--axis)"></i>new</span>
      <span class="key"><i style="background:${col.learning}"></i>learning</span><span class="key"><i style="background:${col.mastered}"></i>mastered</span></div>
    <table class="plain"><thead><tr><th>Topic</th><th style="width:40%"></th><th class="num">New</th><th class="num">Learning</th><th class="num">Mastered</th><th class="num">Recall</th></tr></thead><tbody>
    ${rows.map(([t, s]) => `<tr class="${s.archived ? 'muted' : ''}"><td><a href="quiz.html?scope=${encodeURIComponent('topic:' + t)}">${h(t)}</a>${s.archived ? ' <span class="chip">archived</span>' : s.priority !== 'normal' ? ` <span class="chip">${h(s.priority)}</span>` : ''}</td>
      <td><div class="stackbar" title="${s.new} new, ${s.learning} learning, ${s.mastered} mastered">${['new', 'learning', 'mastered'].filter(k => s[k]).map(k =>
        `<div style="flex:${s[k]};background:${col[k]}"></div>`).join('')}</div></td>
      <td class="num">${s.new}</td><td class="num">${s.learning}</td><td class="num">${s.mastered}</td><td class="num">${pct(s.recall_avg)}</td></tr>`).join('')}
    </tbody></table>`;
}

// ------------------------------------------------------------ calibration

function calibration() {
  const ag = kb.stats.calibration.agreement;
  const rows = Object.entries(ag).sort(([a], [b]) => a.localeCompare(b));
  qs('#agreement').innerHTML = rows.length ? `<table class="plain"><thead><tr><th>Topic</th><th class="num">Reviewed</th><th class="num">Agreed</th><th class="num">You</th><th class="num">Claude</th></tr></thead><tbody>
    ${rows.map(([t, a]) => {
      const bias = (a.self_sum - a.claude_sum) / a.n;
      return `<tr><td>${h(t)}</td><td class="num">${a.n}</td><td class="num">${pct(a.agree / a.n)}</td>
        <td class="num">${pct(a.self_sum / a.n)}</td><td class="num">${pct(a.claude_sum / a.n)}${Math.abs(bias) >= 0.1 ? ` <span class="chip pending">${bias > 0 ? 'you grade high' : 'you grade low'}</span>` : ''}</td></tr>`;
    }).join('')}</tbody></table>`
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
  const list = kb.concepts.map(c => ({ c, s: kb.state.concepts[c.id] }))
    .filter(x => x.s.attempts > 0)
    // Right after a session every recall is near 100%, so break ties by the weaker memory (lower stability).
    .sort((a, b) => (a.s.recall - b.s.recall) || (a.s.stability - b.s.stability)).slice(0, 10);
  qs('#weakest').innerHTML = list.length ? `<table class="plain"><thead><tr><th>Concept</th><th class="num">Recall</th><th class="num">Tries</th><th>Due</th><th></th></tr></thead><tbody>
    ${list.map(({ c, s }) => `<tr><td><a href="${noteHref(c.note)}">${h(c.title)}</a><div class="small muted">${h(c.topic)}</div></td>
      <td class="num">${pct(s.recall)}</td><td class="num">${s.attempts}</td><td class="small">${dueLabel(s)}</td>
      <td class="num"><a class="btn small" href="quiz.html?scope=${encodeURIComponent('concept:' + c.id)}">Quiz this</a></td></tr>`).join('')}
  </tbody></table>` : '<p class="muted small">Nothing tested yet.</p>';
}

function dueLabel(s) {
  if (!s.due) return '–';
  const d = daysBetween(kb.stats.today, s.due.slice(0, 10));
  return d < 0 ? `<span class="chip bad">${-d}d overdue</span>` : d === 0 ? '<span class="chip pending">today</span>' : `in ${d}d`;
}

// ------------------------------------------------------------ concept graph

function graph() {
  const ramp = [0, 1, 2, 3, 4, 5].map(i => css(`--seq-${i}`));
  qs('#recall-scale').style.background = `linear-gradient(90deg, ${ramp.join(',')})`;
  const recallColor = r => ramp[Math.min(5, Math.floor(r * 6))];
  const topics = [...new Set(kb.concepts.map(c => c.topic))];
  const ids = new Set(kb.concepts.map(c => c.id));
  const edges = new Set();
  const els = [
    ...topics.map(t => ({ data: { id: `topic:${t}`, label: t }, classes: 'topic' })),
    ...kb.concepts.map(c => {
      const s = kb.state.concepts[c.id];
      return { data: { id: c.id, parent: `topic:${c.topic}`, label: c.title,
        color: s.attempts ? recallColor(s.recall ?? 0) : css('--empty'),
        size: 18 + 7 * Math.sqrt(s.attempts) } };
    }),
  ];
  for (const c of kb.concepts) for (const r of c.related) {
    const t = kb.index.resolve(r);
    if (!t || !ids.has(t) || t === c.id) continue;
    const key = [c.id, t].sort().join('|');
    if (edges.has(key)) continue;
    edges.add(key);
    els.push({ data: { id: `e:${key}`, source: c.id, target: t } });
  }
  const ink = css('--ink') || '#111', muted = css('--muted'), line = css('--line-strong'), surf2 = css('--surface-2');
  const cy = cytoscape({
    container: qs('#graph'), elements: els, wheelSensitivity: 0.25, minZoom: 0.3, maxZoom: 3,
    style: [
      { selector: 'node', style: { 'background-color': 'data(color)', width: 'data(size)', height: 'data(size)', label: 'data(label)',
          'font-size': 11, color: ink, 'text-valign': 'bottom', 'text-margin-y': 4, 'text-wrap': 'wrap', 'text-max-width': 110,
          'border-width': 1, 'border-color': line } },
      { selector: 'node.topic', style: { 'background-color': surf2, 'background-opacity': 0.5, 'border-color': line, 'border-width': 1,
          label: 'data(label)', 'text-valign': 'top', 'text-halign': 'center', 'font-size': 11, color: muted, shape: 'round-rectangle', padding: 18 } },
      { selector: 'edge', style: { width: 1.5, 'line-color': line, 'curve-style': 'bezier', opacity: 0.8 } },
      { selector: 'node:selected', style: { 'border-width': 3, 'border-color': css('--accent') } },
      { selector: '.faded', style: { opacity: 0.25 } },
    ],
    layout: {
      name: 'cose', animate: false, padding: 24, randomize: false, numIter: 2500, nodeOverlap: 24,
      componentSpacing: 80, nestingFactor: 0.6, gravity: 0.4, nodeRepulsion: () => 12000,
      // Edges across topics are longer and looser so topic groups don't get pulled into each other.
      idealEdgeLength: e => (e.source().parent().id() === e.target().parent().id() ? 70 : 220),
      edgeElasticity: e => (e.source().parent().id() === e.target().parent().id() ? 120 : 20),
    },
  });
  cy.on('tap', 'node', e => {
    const n = e.target;
    if (n.hasClass('topic')) return;
    cy.elements().removeClass('faded');
    cy.elements().not(n.closedNeighborhood()).not(n.closedNeighborhood().parents()).addClass('faded');
    nodePanel(n.id());
  });
  cy.on('tap', e => { if (e.target === cy) { cy.elements().removeClass('faded'); qs('#node-panel').innerHTML = '<span class="muted">Select a concept.</span>'; } });
  cy.on('mouseover', 'node', e => {
    if (e.target.hasClass('topic')) return;
    const s = kb.state.concepts[e.target.id()];
    showTip(e.originalEvent, `<b>${h(e.target.data('label'))}</b><br>${s.attempts ? `Recall ${pct(s.recall)} · ${s.attempts} attempt${s.attempts > 1 ? 's' : ''}` : 'Untested'}`);
  });
  cy.on('mouseout', 'node', hideTip);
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
