// Force-directed concept graph drawn on a canvas, in the spirit of Obsidian's graph view.
// No dependencies. Scroll or pinch to zoom at the pointer, drag the background to pan,
// drag a node to move it (its neighbours follow), double-click the background to fit.

const positions = new Map(); // id -> {x, y}; kept across re-renders so the layout doesn't reshuffle
let savedView = null;        // {k, tx, ty} relative to the canvas centre, kept across re-renders

/**
 * @param {HTMLElement} host  element the canvas fills
 * @param {object} opts
 *   nodes:  [{id, label, group, color, size}]     size = radius in world units
 *   links:  [{source, target}]                    ids
 *   groups: {name: colour}                        soft hull colour per group
 *   theme:  {ink, muted, line, accent, surface}
 *   onSelect(id|null), onHover(node|null, pointerEvent)
 */
export function forceGraph(host, opts) {
  const { theme } = opts;
  const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const canvas = document.createElement('canvas');
  canvas.tabIndex = 0;
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'Concept graph. Scroll to zoom, drag to pan, plus and minus keys zoom, 0 fits the view.');
  canvas.style.cssText = 'display:block;width:100%;height:100%;touch-action:none;cursor:grab;outline:none';
  host.replaceChildren(canvas);
  const ctx = canvas.getContext('2d');

  // ---------------------------------------------------------------- model
  const nodes = opts.nodes.map(n => ({ ...n, x: 0, y: 0, vx: 0, vy: 0, fx: null, fy: null, deg: 0, nbrs: new Set() }));
  const byId = new Map(nodes.map(n => [n.id, n]));
  const links = [];
  for (const l of opts.links) {
    const s = byId.get(l.source), t = byId.get(l.target);
    if (!s || !t || s === t) continue;
    s.deg++; t.deg++; s.nbrs.add(t); t.nbrs.add(s);
    links.push({ s, t, same: s.group === t.group });
  }
  const groupNames = [...new Set(nodes.map(n => n.group))];

  // Seed: groups on a ring, members on a sunflower spiral around their group centre.
  // A good start matters more than iteration count for a tidy result.
  let fresh = 0;
  groupNames.forEach((g, gi) => {
    const members = nodes.filter(n => n.group === g);
    const R = groupNames.length > 1 ? 40 * Math.sqrt(nodes.length) : 0;
    const a = (2 * Math.PI * gi) / groupNames.length;
    const cx = R * Math.cos(a), cy = R * Math.sin(a);
    members.forEach((n, i) => {
      const p = positions.get(n.id);
      if (p) { n.x = p.x; n.y = p.y; return; }
      fresh++;
      const r = 14 * Math.sqrt(i + 0.5), t = i * 2.39996;
      n.x = cx + r * Math.cos(t); n.y = cy + r * Math.sin(t);
    });
  });

  // ---------------------------------------------------------------- physics (d3-force style)
  let alpha = fresh ? 1 : 0.15;
  const alphaMin = 0.002, alphaDecay = 0.025, velocityDecay = 0.45;
  const REPEL = 220, CENTER = 0.05, CLUSTER = 0.06;

  function tick() {
    // Many-body repulsion (O(n²); fine for a few hundred concepts).
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j];
        let dx = b.x - a.x, dy = b.y - a.y, d2 = dx * dx + dy * dy;
        if (d2 === 0) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = dx * dx + dy * dy; }
        if (d2 > 250000) continue; // ignore pairs further than 500 apart
        const f = (REPEL * alpha) / Math.max(d2, 25);
        a.vx -= dx * f; a.vy -= dy * f; b.vx += dx * f; b.vy += dy * f;
      }
    }
    // Springs: short and firm inside a topic, long and loose across topics.
    for (const l of links) {
      const { s, t } = l;
      const dist = l.same ? 45 : 130;
      const strength = (l.same ? 0.7 : 0.15) / Math.min(s.deg, t.deg);
      let dx = t.x + t.vx - s.x - s.vx, dy = t.y + t.vy - s.y - s.vy;
      const d = Math.hypot(dx, dy) || 1;
      const k = ((d - dist) / d) * alpha * strength;
      dx *= k; dy *= k;
      const bias = s.deg / (s.deg + t.deg);
      t.vx -= dx * bias; t.vy -= dy * bias; s.vx += dx * (1 - bias); s.vy += dy * (1 - bias);
    }
    // Pull members toward their group's centroid, and everything gently toward the origin so
    // disconnected pieces stay on screen instead of drifting away.
    const cent = new Map();
    for (const n of nodes) { const c = cent.get(n.group) ?? cent.set(n.group, { x: 0, y: 0, n: 0 }).get(n.group); c.x += n.x; c.y += n.y; c.n++; }
    for (const n of nodes) {
      const c = cent.get(n.group);
      n.vx += (c.x / c.n - n.x) * CLUSTER * alpha + -n.x * CENTER * alpha;
      n.vy += (c.y / c.n - n.y) * CLUSTER * alpha + -n.y * CENTER * alpha;
    }
    // Collision: keep discs (plus a margin) from overlapping.
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j], min = a.size + b.size + 6;
        const dx = b.x - a.x, dy = b.y - a.y, d2 = dx * dx + dy * dy;
        if (d2 >= min * min || d2 === 0) continue;
        const d = Math.sqrt(d2), push = ((min - d) / d) * 0.5;
        a.x -= dx * push; a.y -= dy * push; b.x += dx * push; b.y += dy * push;
      }
    }
    for (const n of nodes) {
      if (n.fx != null) { n.x = n.fx; n.y = n.fy; n.vx = n.vy = 0; continue; }
      n.vx *= 1 - velocityDecay; n.vy *= 1 - velocityDecay;
      n.x += n.vx; n.y += n.vy;
    }
    alpha += (0 - alpha) * alphaDecay;
  }

  // Settle most of the layout before the first frame so the initial view is already readable.
  const budget = Math.max(30, Math.min(400, Math.floor(4e6 / Math.max(1, nodes.length ** 2))));
  if (fresh) for (let i = 0; i < budget && alpha > 0.05; i++) tick();
  if (reduceMotion) while (alpha > alphaMin) tick();

  // ---------------------------------------------------------------- view
  let W = 0, H = 0, dpr = 1;
  let k = 1, tx = 0, ty = 0; // screen = world * k + t
  let minK = 0.1;
  const maxK = 4;
  const toWorld = (sx, sy) => [(sx - tx) / k, (sy - ty) / k];

  function bounds() {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of nodes) {
      x0 = Math.min(x0, n.x - n.size - 30); x1 = Math.max(x1, n.x + n.size + 30);
      y0 = Math.min(y0, n.y - n.size - 30); y1 = Math.max(y1, n.y + n.size + 34);
    }
    return nodes.length ? { x0, y0, x1, y1 } : { x0: -100, y0: -100, x1: 100, y1: 100 };
  }

  let anim = null; // {from, to, t0}
  function fit(animate = true) {
    const b = bounds(), pad = 24;
    const kk = Math.min(maxK, 1.6, Math.min((W - 2 * pad) / (b.x1 - b.x0), (H - 2 * pad) / (b.y1 - b.y0)));
    minK = Math.min(0.1, kk * 0.5);
    const to = { k: kk, tx: W / 2 - ((b.x0 + b.x1) / 2) * kk, ty: H / 2 - ((b.y0 + b.y1) / 2) * kk };
    setView(to, animate);
  }
  function setView(to, animate) {
    if (!animate || reduceMotion) { ({ k, tx, ty } = to); anim = null; }
    else anim = { from: { k, tx, ty }, to, t0: performance.now() };
    wake();
  }
  function zoomAt(sx, sy, factor, animate = false) {
    const nk = Math.max(minK, Math.min(maxK, k * factor));
    const [wx, wy] = toWorld(sx, sy);
    setView({ k: nk, tx: sx - wx * nk, ty: sy - wy * nk }, animate);
  }
  function centerOn(n) {
    const nk = Math.max(k, 1.2);
    setView({ k: nk, tx: W / 2 - n.x * nk, ty: H / 2 - n.y * nk }, true);
  }

  function resize() {
    const r = host.getBoundingClientRect();
    const oldW = W, oldH = H;
    W = Math.max(1, r.width); H = Math.max(1, r.height); dpr = devicePixelRatio || 1;
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    if (!oldW) {
      if (savedView) { k = savedView.k; tx = W / 2 + savedView.cx; ty = H / 2 + savedView.cy; minK = Math.min(0.1, k * 0.5); }
      else fit(false);
    } else { tx += (W - oldW) / 2; ty += (H - oldH) / 2; } // keep the same point centred
    draw(); // paint now: resizing a canvas clears it, and the next animation frame may be a while
    wake();
  }

  // ---------------------------------------------------------------- interaction
  let hover = null, selected = null, drag = null;
  const pointers = new Map();
  let pinch = null;

  function hit(sx, sy) {
    const [wx, wy] = toWorld(sx, sy);
    let best = null, bd = Infinity;
    for (const n of nodes) {
      const d = Math.hypot(n.x - wx, n.y - wy), reach = n.size + 6 / k;
      if (d < reach && d < bd) { best = n; bd = d; }
    }
    return best;
  }
  const local = e => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };

  canvas.addEventListener('pointerdown', e => {
    canvas.focus({ preventScroll: true });
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, local(e));
    if (pointers.size === 2) { // pinch
      const [a, b] = [...pointers.values()];
      pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), k };
      drag = null;
      return;
    }
    const [sx, sy] = local(e);
    const n = hit(sx, sy);
    anim = null;
    drag = { node: n, sx, sy, tx, ty, moved: false };
    if (n) { n.fx = n.x; n.fy = n.y; }
    canvas.style.cursor = 'grabbing';
  });

  canvas.addEventListener('pointermove', e => {
    const [sx, sy] = local(e);
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, [sx, sy]);
    if (pinch && pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
      zoomAt((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (pinch.k * d) / pinch.d / k);
      return;
    }
    if (drag) {
      if (!drag.moved && Math.hypot(sx - drag.sx, sy - drag.sy) > 3) {
        drag.moved = true;
        if (drag.node) reheat(0.3);
        opts.onHover?.(null, e);
      }
      if (!drag.moved) return;
      if (drag.node) { const [wx, wy] = toWorld(sx, sy); drag.node.fx = wx; drag.node.fy = wy; }
      else { tx = drag.tx + sx - drag.sx; ty = drag.ty + sy - drag.sy; }
      wake();
      return;
    }
    const n = hit(sx, sy);
    if (n !== hover) { hover = n; canvas.style.cursor = n ? 'pointer' : 'grab'; wake(); }
    opts.onHover?.(n, e);
  });

  function endPointer(e) {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (!drag) return;
    const d = drag; drag = null;
    canvas.style.cursor = hover ? 'pointer' : 'grab';
    if (d.node) { d.node.fx = d.node.fy = null; }
    if (!d.moved && e.type === 'pointerup') select(d.node);
    wake();
  }
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);
  canvas.addEventListener('pointerleave', e => { if (!drag) { hover = null; opts.onHover?.(null, e); wake(); } });

  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    const [sx, sy] = local(e);
    // Pinch on a trackpad arrives as ctrl+wheel with small deltas; mouse wheels send large ones.
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    zoomAt(sx, sy, Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0015)));
  }, { passive: false });

  canvas.addEventListener('dblclick', e => {
    const [sx, sy] = local(e);
    const n = hit(sx, sy);
    if (n) centerOn(n); else fit();
  });

  canvas.addEventListener('keydown', e => {
    const step = 60;
    const keys = {
      '+': () => zoomAt(W / 2, H / 2, 1.3, true), '=': () => zoomAt(W / 2, H / 2, 1.3, true),
      '-': () => zoomAt(W / 2, H / 2, 1 / 1.3, true), '0': () => fit(),
      ArrowLeft: () => { tx += step; wake(); }, ArrowRight: () => { tx -= step; wake(); },
      ArrowUp: () => { ty += step; wake(); }, ArrowDown: () => { ty -= step; wake(); },
      Escape: () => select(null),
    };
    if (keys[e.key]) { e.preventDefault(); keys[e.key](); }
  });

  function select(n) {
    selected = n;
    opts.onSelect?.(n ? n.id : null);
    wake();
  }

  function reheat(a) { alpha = Math.max(alpha, a); wake(); }

  // ---------------------------------------------------------------- drawing
  function hull(pts) { // monotone chain
    if (pts.length < 3) return pts;
    pts = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lo = [], up = [];
    for (const p of pts) { while (lo.length >= 2 && cross(lo.at(-2), lo.at(-1), p) <= 0) lo.pop(); lo.push(p); }
    for (const p of pts.reverse()) { while (up.length >= 2 && cross(up.at(-2), up.at(-1), p) <= 0) up.pop(); up.push(p); }
    return lo.slice(0, -1).concat(up.slice(0, -1));
  }

  function draw() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.setTransform(dpr * k, 0, 0, dpr * k, dpr * tx, dpr * ty);

    const focus = hover ?? selected;
    const lit = focus ? new Set([focus, ...focus.nbrs]) : null;

    // Topic hulls: a padded convex hull is the hull path stroked with a thick round-joined line.
    const groupLabels = [];
    for (const g of groupNames) {
      const members = nodes.filter(n => n.group === g);
      const pts = hull(members.map(n => [n.x, n.y]));
      const pad = 22;
      ctx.globalAlpha = lit && !members.some(n => lit.has(n)) ? 0.04 : 0.1;
      ctx.fillStyle = ctx.strokeStyle = opts.groups[g] ?? theme.muted;
      ctx.lineJoin = ctx.lineCap = 'round';
      ctx.lineWidth = pad * 2;
      ctx.beginPath();
      pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      if (pts.length === 1) ctx.lineTo(pts[0][0] + 0.01, pts[0][1]);
      ctx.closePath();
      ctx.fill(); ctx.stroke();
      let top = Infinity, sx = 0;
      for (const n of members) { if (n.y < top) top = n.y; sx += n.x; }
      groupLabels.push({ g, x: sx / members.length, y: top - pad - 6, dim: lit && !members.some(n => lit.has(n)) });
    }
    ctx.globalAlpha = 1;

    // Edges
    const lw = Math.max(0.6, 1.2 / Math.sqrt(k));
    for (const l of links) {
      const on = lit && (l.s === focus || l.t === focus);
      ctx.globalAlpha = lit ? (on ? 0.95 : 0.08) : 0.55;
      ctx.strokeStyle = on ? theme.accent : theme.line;
      ctx.lineWidth = on ? lw * 1.8 : lw;
      ctx.beginPath(); ctx.moveTo(l.s.x, l.s.y); ctx.lineTo(l.t.x, l.t.y); ctx.stroke();
    }

    // Nodes
    for (const n of nodes) {
      ctx.globalAlpha = lit && !lit.has(n) ? 0.18 : 1;
      ctx.beginPath(); ctx.arc(n.x, n.y, n.size, 0, 2 * Math.PI);
      ctx.fillStyle = n.color; ctx.fill();
      ctx.lineWidth = (n === selected ? 3 : n === hover ? 2 : 1) / k;
      ctx.strokeStyle = n === selected || n === hover ? theme.accent : theme.line;
      ctx.stroke();
    }

    // Labels in screen space so text stays crisp and a constant size; fade in as you zoom.
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const zoomFade = Math.max(0, Math.min(1, (k - 0.9) / 0.4));
    ctx.font = `12px ${getComputedStyle(canvas).fontFamily}`;
    for (const n of nodes) {
      const strong = n === focus || (lit && lit.has(n)) || n === selected;
      const a = strong ? 1 : lit ? zoomFade * 0.15 : zoomFade;
      if (a < 0.03) continue;
      const sx = n.x * k + tx, sy = (n.y + n.size) * k + ty + 3;
      if (sx < -100 || sx > W + 100 || sy < -20 || sy > H + 20) continue;
      ctx.globalAlpha = a;
      ctx.font = `${n === focus ? '600 ' : ''}12px ${getComputedStyle(canvas).fontFamily}`;
      const text = n.label.length > 32 && !strong ? n.label.slice(0, 30) + '…' : n.label;
      ctx.lineWidth = 3; ctx.strokeStyle = theme.surface; ctx.lineJoin = 'round';
      ctx.strokeText(text, sx, sy);
      ctx.fillStyle = theme.ink; ctx.fillText(text, sx, sy);
    }
    // Topic labels: always shown, so the map is legible when zoomed out.
    ctx.font = `600 12px ${getComputedStyle(canvas).fontFamily}`;
    ctx.textBaseline = 'bottom';
    for (const gl of groupLabels) {
      ctx.globalAlpha = gl.dim ? 0.3 : 0.9;
      const sx = gl.x * k + tx, sy = gl.y * k + ty;
      ctx.lineWidth = 3; ctx.strokeStyle = theme.surface;
      ctx.strokeText(gl.g, sx, sy);
      ctx.fillStyle = theme.muted; ctx.fillText(gl.g, sx, sy);
    }
    ctx.globalAlpha = 1;
  }

  // ---------------------------------------------------------------- loop
  let raf = 0, dead = false;
  function frame(now) {
    raf = 0;
    if (dead) return;
    let busy = false;
    if (anim) {
      const t = Math.min(1, (now - anim.t0) / 350), e = 1 - (1 - t) ** 3;
      k = anim.from.k + (anim.to.k - anim.from.k) * e;
      tx = anim.from.tx + (anim.to.tx - anim.from.tx) * e;
      ty = anim.from.ty + (anim.to.ty - anim.from.ty) * e;
      if (t >= 1) anim = null; else busy = true;
    }
    if (alpha > alphaMin || drag?.node) { tick(); busy = true; }
    draw();
    if (busy) wake();
  }
  function wake() { if (!raf && !dead && W) raf = requestAnimationFrame(frame); }

  const ro = new ResizeObserver(resize);
  ro.observe(host);

  return {
    fit: () => fit(),
    zoomIn: () => zoomAt(W / 2, H / 2, 1.4, true),
    zoomOut: () => zoomAt(W / 2, H / 2, 1 / 1.4, true),
    reheat: () => reheat(0.6),
    focus(id) { const n = byId.get(id); if (n) { select(n); centerOn(n); } },
    select(id) { selected = byId.get(id) ?? null; wake(); },
    search(q) {
      q = q.trim().toLowerCase();
      if (!q) return [];
      return nodes.filter(n => n.label.toLowerCase().includes(q) || n.id.includes(q)).map(n => n.id);
    },
    destroy() {
      dead = true;
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      for (const n of nodes) positions.set(n.id, { x: n.x, y: n.y });
      if (W) savedView = { k, cx: tx - W / 2, cy: ty - H / 2 };
    },
  };
}
