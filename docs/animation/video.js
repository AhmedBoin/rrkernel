// rrkernel, animated: every schedule shown here is computed by sim.js (a copy of the kernel's
// tick rule) at load time. Draw code works in a fixed 1280x720 frame; the canvas is scaled.
{
  'use strict';
  const W = 1280, H = 720;
  const C = {
    bg: '#16191c', panel: '#1f2428', line: '#2e363c', steel: '#d5dbe0', dim: '#8d98a1',
    white: '#ffffff', red: '#e8251a', ink: '#0d1013', idle: '#262c31',
  };
  const TASK = {
    A: '#39b6e6', B: '#f0b429', C: '#ff7a90', D: '#a78bfa', E: '#5eead4', N: '#5eead4',
    X: '#c3ccd4', Y: '#9aa6b0', P: '#39b6e6', Q: '#f0b429', R: '#ff7a90',
  };
  const colorOf = (n) => TASK[n] || '#c3ccd4';
  const FT = '"Inter Tight", Inter, system-ui, sans-serif';
  const FB = 'Inter, system-ui, sans-serif';
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, k) => a + (b - a) * k;
  const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2);
  const back = (t) => { const c = 1.7; return 1 + (c + 1) * ((t - 1) ** 3) + c * ((t - 1) ** 2); };
  const fmt = (v) => (Math.abs(v - Math.round(v)) < 1e-6 ? String(Math.round(v)) : v.toFixed(1));

  function txt(ctx, s, x, y, size, o = {}) {
    ctx.font = `${o.w || 400} ${size}px ${o.t ? FT : FB}`;
    ctx.fillStyle = o.c || C.steel;
    ctx.textAlign = o.a || 'left';
    ctx.textBaseline = o.b || 'alphabetic';
    ctx.fillText(s, x, y);
  }
  function wrap(ctx, s, maxW, size, w) {
    ctx.font = `${w || 400} ${size}px ${FB}`;
    const words = s.split(' '), lines = [];
    let line = '';
    for (const wd of words) {
      const t = line ? line + ' ' + wd : wd;
      if (ctx.measureText(t).width > maxW && line) { lines.push(line); line = wd; } else line = t;
    }
    if (line) lines.push(line);
    return lines;
  }
  function rr(ctx, x, y, w, h, r) { ctx.beginPath(); ctx.roundRect(x, y, Math.max(0, w), h, r); }
  function pill(ctx, s, x, y, color) { // a small label on a solid ground, readable over lines
    ctx.font = `600 13px ${FB}`;
    const w = ctx.measureText(s).width;
    ctx.fillStyle = C.bg; ctx.fillRect(x - 3, y - 12, w + 6, 16);
    txt(ctx, s, x, y, 13, { c: color, w: 600 });
  }
  function mix(hex, k) { // blend a colour toward the background
    const n = parseInt(hex.slice(1), 16), b = parseInt(C.bg.slice(1), 16);
    const ch = (s) => Math.round(lerp((n >> s) & 255, (b >> s) & 255, k));
    return `rgb(${ch(16)},${ch(8)},${ch(0)})`;
  }

  // --- shared pieces ----------------------------------------------------------------
  const X0 = 176, XR = 1240;

  function header(ctx, title, tick, pulse) {
    txt(ctx, title, 40, 54, 30, { t: true, w: 600, c: C.white });
    if (tick == null) return;
    txt(ctx, `tick ${tick}`, 1206, 52, 17, { a: 'right', c: C.steel, w: 500 });
    ctx.beginPath(); ctx.arc(1226, 46, 8, 0, 7);
    ctx.fillStyle = pulse > 0.02 ? `rgba(232,37,26,${0.25 + 0.75 * pulse})` : '#3a2422'; ctx.fill();
    txt(ctx, 'timer', 1226, 72, 12, { a: 'center', c: C.dim });
  }

  function block(ctx, x, y, w, h, leaf, label, alpha) {
    if (w <= 0.3) return;
    ctx.save();
    ctx.globalAlpha = alpha == null ? 1 : alpha;
    if (!leaf) {
      ctx.fillStyle = C.idle; ctx.fillRect(x, y, w, h);
      ctx.save(); ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip();
      ctx.strokeStyle = '#3a444c'; ctx.lineWidth = 2;
      for (let i = -h; i < w; i += 9) { ctx.beginPath(); ctx.moveTo(x + i, y + h); ctx.lineTo(x + i + h, y); ctx.stroke(); }
      ctx.restore();
      if (label && w > 70) txt(ctx, 'idle (wfi)', x + w / 2, y + h / 2 + 1, 13, { a: 'center', b: 'middle', c: C.dim });
    } else {
      ctx.fillStyle = colorOf(leaf); ctx.fillRect(x, y, w, h);
      ctx.fillStyle = C.bg; ctx.fillRect(x, y, 1.5, h);
      if (label && w > 15) txt(ctx, label, x + w / 2, y + h / 2 + 1, w > 40 ? 16 : 14, { a: 'center', b: 'middle', c: C.ink, w: 700, t: true });
    }
    ctx.restore();
  }

  function ruler(ctx, ticks, px, y, tau, every) {
    ctx.strokeStyle = '#4a555e'; ctx.lineWidth = 1;
    for (let k = 0; k <= ticks; k++) {
      const x = X0 + k * px, big = k % every === 0;
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x, y + (big ? 9 : 5)); ctx.stroke();
      if (big) txt(ctx, String(k), x, y + 22, 12, { a: 'center', c: C.dim });
    }
    if (tau != null && tau > 0) {
      const k = Math.floor(tau + 1e-9), a = Math.exp(-(tau - k) * 3.5);
      if (k > 0) { ctx.beginPath(); ctx.arc(X0 + k * px, y + 4, 4 + 3 * a, 0, 7); ctx.fillStyle = `rgba(232,37,26,${a})`; ctx.fill(); }
    }
  }

  function caption(ctx, list, s, dur) {
    let cur = null;
    for (const c of list) if (s >= c.s) cur = c;
    if (!cur) return;
    const a = clamp((s - cur.s) / 0.35, 0, 1) * clamp((dur - s) / 0.3, 0, 1);
    const lines = wrap(ctx, cur.text, 1180, 23, 500);
    ctx.save(); ctx.globalAlpha = a;
    const y0 = 700 - (lines.length - 1) * 30;
    lines.forEach((l, i) => txt(ctx, l, 40, y0 + i * 30, 23, { c: C.white, w: 500 }));
    ctx.restore();
  }

  // --- the scheduling tree -------------------------------------------------------------
  const LW = 104, LH = 66, GAP = 14, PAD = 10, HEAD = 28;
  function measure(by, name) {
    const n = by[name];
    if (n.kind !== 'group') return { n, w: LW, h: LH, kids: [] };
    const kids = n.kids.map((k) => measure(by, k));
    const w = kids.reduce((a, k) => a + k.w, 0) + GAP * Math.max(0, kids.length - 1) + PAD * 2;
    const h = HEAD + Math.max(LH, ...kids.map((k) => k.h)) + PAD + 6;
    return { n, w: Math.max(w, 170), h, kids };
  }

  function tree(ctx, snap, tau, rate) {
    const by = {};
    snap.nodes.forEach((n) => { by[n.name] = n; });
    const path = new Set();
    for (let p = snap.running && by[snap.running]; p; p = p.parent && by[p.parent]) path.add(p.name);
    const items = by.root.kids.map((k) => measure(by, k));
    const RG = 30, total = items.reduce((a, i) => a + i.w, 0) + RG * (items.length - 1);
    let x = (W - total) / 2;
    const y = 98, maxH = Math.max(...items.map((i) => i.h));
    const centers = [];
    items.forEach((it) => { draw(it, x, y, by.root); centers.push(x + it.w / 2); x += it.w + RG; });
    if (items.length > 1) { // the ring: after the last comes the first
      const yb = y + maxH + 14, xl = centers[0], xr = centers[centers.length - 1];
      ctx.strokeStyle = '#59656f'; ctx.lineWidth = 1.5; ctx.setLineDash([]);
      ctx.beginPath(); ctx.moveTo(xr, y + items[items.length - 1].h + 2); ctx.lineTo(xr, yb); ctx.lineTo(xl, yb); ctx.lineTo(xl, y + items[0].h + 8); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(xl - 5, y + items[0].h + 12); ctx.lineTo(xl, y + items[0].h + 4); ctx.lineTo(xl + 5, y + items[0].h + 12); ctx.stroke();
      txt(ctx, 'round-robin ring', (xl + xr) / 2, yb + 15, 12, { a: 'center', c: C.dim });
    }

    function draw(it, x, y, parent) {
      const n = it.n;
      const age = n.born > 0 ? (tau - n.born) / rate : 9;
      ctx.save();
      if (age < 0.6) {
        const k = back(clamp(age / 0.6, 0, 1));
        ctx.translate(x + it.w / 2, y + it.h / 2); ctx.scale(k, k); ctx.translate(-(x + it.w / 2), -(y + it.h / 2));
        ctx.globalAlpha = clamp(age / 0.25, 0, 1);
      }
      if (n.kind === 'group') group(it, x, y); else leaf(n, x, y);
      ctx.restore();
      if (parent && parent.cursor === n.name && parent.kids.length > 1) {
        const cx = x + it.w / 2, cy = y + it.h + 3;
        ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx - 6, cy + 8); ctx.lineTo(cx + 6, cy + 8); ctx.closePath();
        ctx.fillStyle = C.red; ctx.fill();
      }
    }
    function group(it, x, y) {
      const n = it.n, on = path.has(n.name);
      rr(ctx, x, y, it.w, it.h, 12);
      ctx.fillStyle = on ? 'rgba(255,255,255,0.05)' : 'rgba(255,255,255,0.025)'; ctx.fill();
      ctx.lineWidth = on ? 2 : 1.2; ctx.strokeStyle = on ? C.steel : '#4b565f'; ctx.stroke();
      txt(ctx, `${n.name}`, x + 12, y + 20, 16, { w: 700, t: true, c: C.white });
      txt(ctx, `group, ${n.slice}-tick slot`, x + 30, y + 20, 13, { c: C.dim });
      const bw = 56, bx = x + it.w - bw - 12, by2 = y + 12;
      rr(ctx, bx, by2, bw, 7, 3); ctx.fillStyle = C.line; ctx.fill();
      rr(ctx, bx, by2, bw * clamp(n.remaining / n.slice, 0, 1), 7, 3); ctx.fillStyle = on ? C.white : '#7d8892'; ctx.fill();
      let cx = x + PAD;
      it.kids.forEach((k) => { draw(k, cx, y + HEAD + 2, n); cx += k.w + GAP; });
    }
    function leaf(n, x, y) {
      const col = colorOf(n.name), on = snap.running === n.name;
      if (n.state === 'Blocked') {
        rr(ctx, x, y, LW, LH, 10); ctx.fillStyle = '#20262a'; ctx.fill();
        ctx.setLineDash([5, 4]); ctx.lineWidth = 1.5; ctx.strokeStyle = '#5d6872'; ctx.stroke(); ctx.setLineDash([]);
        txt(ctx, n.name, x + 12, y + 27, 22, { w: 700, t: true, c: '#6d7882' });
        txt(ctx, 'z z', x + 40, y + 24, 15, { w: 700, c: '#6d7882' });
        txt(ctx, `wakes at ${n.deadline}`, x + 12, y + 50, 12, { c: C.steel });
        return;
      }
      ctx.save();
      if (on) { ctx.shadowColor = col; ctx.shadowBlur = 24; }
      rr(ctx, x, y, LW, LH, 10); ctx.fillStyle = on ? col : mix(col, 0.78); ctx.fill();
      ctx.restore();
      rr(ctx, x, y, LW, LH, 10); ctx.lineWidth = 2; ctx.strokeStyle = col; ctx.stroke();
      txt(ctx, n.name, x + 12, y + 27, 22, { w: 700, t: true, c: on ? C.ink : col });
      const saved = !on && n.remaining > 0 && n.remaining < n.slice;
      txt(ctx, saved ? `${n.remaining} saved` : `${n.slice} tick${n.slice > 1 ? 's' : ''}`, x + LW - 9, y + 24, 12,
        { a: 'right', c: on ? C.ink : saved ? C.white : C.dim, w: saved ? 700 : 400 });
      for (let i = 0; i < n.slice; i++) {
        ctx.beginPath(); ctx.arc(x + 15 + i * 12, y + 50, 4.5, 0, 7);
        if (i < n.remaining) { ctx.fillStyle = on ? C.ink : col; ctx.fill(); }
        else { ctx.lineWidth = 1.2; ctx.strokeStyle = on ? 'rgba(13,16,19,0.45)' : '#56616b'; ctx.stroke(); }
      }
    }
  }

  // --- derived group timelines: slots joined end to end ---------------------------------
  function descendants(K, name) {
    const g = K.nodes.find((n) => n.name === name), out = new Set();
    for (const n of K.nodes) for (let p = n.parent; p; p = p.parent) if (p === g) { out.add(n.name); break; }
    return out;
  }
  function derive(parentPieces, set, fly) {
    const slots = [];
    let v = 0;
    for (const p of parentPieces) {
      if (!p.leaf || !set.has(p.leaf)) continue;
      const last = slots[slots.length - 1];
      if (!last || Math.abs(last.src1 - p.p0) > 1e-6) slots.push({ v0: v, src0: p.p0, src1: p.p0, pieces: [], ready: 0 });
      const s = slots[slots.length - 1], len = p.p1 - p.p0;
      s.pieces.push({ p0: v, p1: v + len, leaf: p.leaf });
      s.src1 = p.p1; s.ready = Math.max(s.ready, p.ready); v += len;
    }
    slots.forEach((s) => { s.v1 = v === 0 ? 0 : s.v0 + (s.src1 - s.src0); s.land = s.ready + fly; });
    const pieces = [];
    slots.forEach((s) => s.pieces.forEach((p) => pieces.push({ p0: p.p0, p1: p.p1, leaf: p.leaf, ready: s.land })));
    return { slots, pieces, total: v };
  }
  function runs(pieces) { // merge same-leaf neighbours for labels
    const out = [];
    for (const p of pieces) {
      const l = out[out.length - 1];
      if (l && l.leaf === p.leaf && Math.abs(l.p1 - p.p0) < 1e-6) l.p1 = p.p1; else out.push({ ...p });
    }
    return out;
  }

  // --- a scheduling scene ----------------------------------------------------------------
  function sched(o) {
    const K = RRSim.build(o.spec);
    const r = RRSim.run(K, o.ticks, o.events || []);
    const rate = o.rate, lead = o.lead == null ? 2 : o.lead, fly = 0.9;
    const tauOf = (s) => clamp((s - lead) * rate, 0, o.ticks);
    const secOf = (t) => lead + t / rate;
    const px = (XR - X0) / o.ticks;
    const every = o.ticks > 30 ? 5 : 2;
    const REAL = 382, SH = 40;
    const stripY = (i) => 492 + i * 86;
    let parent = r.segs.map((g) => ({ p0: g.t0, p1: g.t1, leaf: g.leaf, ready: secOf(g.t1) }));
    const strips = (o.strips || []).map((name) => {
      const d = derive(parent, descendants(K, name), fly);
      d.name = name; parent = d.pieces;
      return d;
    });
    let end = secOf(o.ticks);
    strips.forEach((st) => st.slots.forEach((sl) => { end = Math.max(end, sl.land); }));
    const dur = end + (o.tail == null ? 3.5 : o.tail);
    const caps = o.captions.map((c) => ({ s: c.tau != null ? secOf(c.tau) : c.s, text: c.text }));
    const snapAt = (tau) => { let s = r.snaps[0]; for (const x of r.snaps) if (x.t <= tau + 1e-9) s = x; return s; };

    return {
      title: o.title, dur, caps, draw(ctx, s) {
        const tau = tauOf(s), k = Math.floor(tau + 1e-9);
        header(ctx, o.title, k, s > lead ? Math.exp(-(tau - k) * 3.5) : 0);
        tree(ctx, snapAt(tau), tau, rate);
        // the real CPU timeline
        txt(ctx, 'CPU', 40, REAL + 17, 15, { w: 600, c: C.white });
        txt(ctx, 'real time', 40, REAL + 35, 13, { c: C.dim });
        rr(ctx, X0 - 3, REAL - 3, o.ticks * px + 6, SH + 6, 6); ctx.fillStyle = C.panel; ctx.fill();
        for (const g of r.segs) {
          if (g.t0 >= tau) break;
          const t1 = Math.min(g.t1, tau);
          block(ctx, X0 + g.t0 * px, REAL, (t1 - g.t0) * px, SH, g.leaf, g.leaf || 'idle', 1);
        }
        ruler(ctx, o.ticks, px, REAL + SH + 4, s > lead ? tau : null, every);
        if (strips[0]) for (const [i, sl] of strips[0].slots.entries()) { // slot brackets
          if (sl.src0 >= tau) break;
          const a = X0 + sl.src0 * px, b = X0 + Math.min(sl.src1, tau) * px;
          ctx.strokeStyle = C.steel; ctx.lineWidth = 1.5;
          ctx.beginPath(); ctx.moveTo(a + 1, REAL - 6); ctx.lineTo(a + 1, REAL - 12); ctx.lineTo(b - 1, REAL - 12); ctx.lineTo(b - 1, REAL - 6); ctx.stroke();
          if (b - a > 62) txt(ctx, `${strips[0].name} slot ${i + 1}`, (a + b) / 2, REAL - 18, 13, { a: 'center', c: C.steel, w: 600 });
        }
        for (const [mi, m] of r.marks.entries()) { // what the threads did
          if (m.t > tau) continue;
          const x = X0 + m.t * px, ly = REAL - 38 - (mi % 2) * 17;
          ctx.strokeStyle = C.red; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(x, ly + 4); ctx.lineTo(x, REAL + SH); ctx.stroke();
        }
        const wakes = new Map(); // one label per wake-up tick
        for (const [mi, m] of r.marks.entries()) {
          if (m.t > tau) continue;
          const x = X0 + m.t * px, ly = REAL - 38 - (mi % 2) * 17;
          const label = m.act === 'sleep' ? `${m.who}: sleep(${m.until - Math.floor(m.t + 1e-9)})` : m.act === 'yield' ? `${m.who}: yield_now()` : m.act === 'exit' ? `${m.who} returns` : `+ ${m.who} inserted`;
          pill(ctx, label, x + 4, ly, C.white);
          if (m.act === 'sleep') wakes.set(m.until, [...(wakes.get(m.until) || []), m.who]);
        }
        [...wakes.entries()].sort((a, b) => a[0] - b[0]).forEach(([until, who], i) => {
          const xw = X0 + until * px, row = i % 2;
          ctx.setLineDash([4, 4]); ctx.strokeStyle = C.red; ctx.lineWidth = 1.5;
          ctx.beginPath(); ctx.moveTo(xw, REAL - 4); ctx.lineTo(xw, REAL + SH + 30 + row * 16); ctx.stroke(); ctx.setLineDash([]);
          pill(ctx, `${who.join(' and ')} wake${who.length > 1 ? '' : 's'} at tick ${until}`, xw + 4, REAL + SH + 42 + row * 16, C.red);
        });
        const ph = X0 + tau * px; // playhead
        ctx.fillStyle = C.red; ctx.fillRect(ph - 1, REAL - 6, 2, SH + 12);
        strips.forEach((st, i) => strip(ctx, st, s, i, i === 0 ? REAL : stripY(i - 1), stripY(i), px));
        caption(ctx, caps, s, dur);
      },
    };

    function strip(ctx, st, s, i, fromY, y, px) {
      txt(ctx, `${st.name}'s own`, 40, y + 17, 15, { w: 600, c: C.white });
      txt(ctx, 'timeline', 40, y + 35, 13, { c: C.dim });
      rr(ctx, X0 - 3, y - 3, st.total * px + 6, SH + 6, 6); ctx.fillStyle = C.panel; ctx.fill();
      const landed = [];
      st.slots.forEach((sl, j) => {
        if (s >= sl.land) { landed.push(sl); sl.pieces.forEach((p) => block(ctx, X0 + p.p0 * px, y, (p.p1 - p.p0) * px, SH, p.leaf, null, 1)); }
      });
      landed.forEach((sl, j) => {
        const a = X0 + sl.v0 * px, b = X0 + sl.v1 * px;
        if (j > 0) {
          ctx.setLineDash([5, 4]); ctx.strokeStyle = C.red; ctx.lineWidth = 2;
          ctx.beginPath(); ctx.moveTo(a, y - 7); ctx.lineTo(a, y + SH + 7); ctx.stroke(); ctx.setLineDash([]);
        }
        if (b - a > 44) txt(ctx, `slot ${j + 1}`, (a + b) / 2, y + SH + 17, 12, { a: 'center', c: C.dim });
      });
      // labels: one per child turn, merged across slot seams ("C 2+2" when a seam cut it)
      const done = [], seams = landed.slice(1).map((sl) => sl.v0);
      landed.forEach((sl) => sl.pieces.forEach((p) => done.push(p)));
      for (const ru of runs(done)) {
        const w = (ru.p1 - ru.p0) * px;
        if (w <= 22) continue;
        const cut = seams.find((v) => v > ru.p0 + 1e-6 && v < ru.p1 - 1e-6);
        const label = cut != null && w > 60 ? `${ru.leaf} ${fmt(cut - ru.p0)}+${fmt(ru.p1 - cut)}` : `${ru.leaf}${w > 34 ? ' ' + fmt(ru.p1 - ru.p0) : ''}`;
        const cx = X0 + (ru.p0 + ru.p1) / 2 * px;
        ctx.font = `700 15px ${FT}`;
        const tw = ctx.measureText(label).width + 8;
        ctx.fillStyle = colorOf(ru.leaf); ctx.fillRect(cx - tw / 2, y + 10, tw, SH - 20);
        txt(ctx, label, cx, y + SH / 2 + 1, 15, { a: 'center', b: 'middle', c: C.ink, w: 700, t: true });
      }
      for (const sl of st.slots) { // slots in flight
        const k0 = sl.land - fly;
        if (s < k0 || s >= sl.land) continue;
        const k = ease((s - k0) / fly);
        const sx = lerp(X0 + sl.src0 * px, X0 + sl.v0 * px, k), sy = lerp(fromY, y, k);
        ctx.save(); ctx.shadowColor = 'rgba(0,0,0,0.6)'; ctx.shadowBlur = 14;
        sl.pieces.forEach((p) => block(ctx, sx + (p.p0 - sl.v0) * px, sy, (p.p1 - p.p0) * px, SH, p.leaf, p.leaf, 0.95));
        ctx.restore();
        rr(ctx, sx, sy, (sl.v1 - sl.v0) * px, SH, 2); ctx.strokeStyle = C.white; ctx.lineWidth = 1.5; ctx.stroke();
      }
    }
  }

  // --- custom scenes -----------------------------------------------------------------------
  function intro() {
    const K = RRSim.build([{ name: 'A', slice: 2 }, { name: 'B', slice: 1 }, { name: 'C', slice: 3 }]);
    const r = RRSim.run(K, 24, []);
    const dur = 13;
    const caps = [
      { s: 0.6, text: 'rrkernel: a preemptive round-robin kernel for microcontrollers, written in Rust.' },
      { s: 6.5, text: 'One hardware timer and a queue of time slots, so the timeline can be computed before the code runs.' },
    ];
    return {
      title: 'Introduction', dur, caps, draw(ctx, s) {
        txt(ctx, 'rrkernel', 80, 250, 120, { t: true, w: 700, c: C.white });
        txt(ctx, 'Exact time slices on any microcontroller,', 86, 312, 30, { c: C.steel });
        txt(ctx, 'from one timer.', 86, 352, 30, { c: C.steel });
        const px = (XR - X0) / 24, tau = clamp(s * 2.2, 0, 24), y = 470;
        rr(ctx, X0 - 3, y - 3, 24 * px + 6, 46, 6); ctx.fillStyle = C.panel; ctx.fill();
        for (const g of r.segs) { if (g.t0 >= tau) break; block(ctx, X0 + g.t0 * px, y, (Math.min(g.t1, tau) - g.t0) * px, 40, g.leaf, g.leaf); }
        ruler(ctx, 24, px, y + 44, tau, 2);
        ctx.fillStyle = C.red; ctx.fillRect(X0 + tau * px - 1, y - 6, 2, 52);
        txt(ctx, 'CPU', 40, y + 17, 15, { w: 600, c: C.white });
        txt(ctx, 'real time', 40, y + 35, 13, { c: C.dim });
        caption(ctx, caps, s, dur);
      },
    };
  }

  function grid() {
    const dur = 17, per = 2.4;
    const caps = [
      { s: 0.4, text: 'Everything runs from one hardware timer: SysTick on Cortex-M, the CLINT timer on RISC-V, the generic timer on ARM-A/R.' },
      { s: 6.2, text: 'It counts core clock cycles and fires a tick when it reaches zero. 1 ms at 168 MHz is exactly 168,000 cycles.' },
      { s: 11.8, text: 'A task switch never stops or restarts it, so tick N always lands exactly N ticks after start.' },
    ];
    return {
      title: 'One timer, one grid', dur, caps, draw(ctx, s) {
        const n = Math.floor(s / per), f = (s % per) / per;
        header(ctx, 'One timer, one grid', n, Math.exp(-f * per * 3.5));
        rr(ctx, 80, 110, 470, 230, 14); ctx.fillStyle = C.panel; ctx.fill();
        txt(ctx, 'SysTick counter', 108, 150, 18, { w: 600, c: C.white });
        const v = Math.round(167999 * (1 - f));
        txt(ctx, v.toLocaleString('en-US'), 108, 236, 72, { t: true, w: 700, c: f < 0.08 ? C.red : C.white });
        rr(ctx, 108, 262, 414, 10, 5); ctx.fillStyle = C.line; ctx.fill();
        rr(ctx, 108, 262, 414 * (1 - f), 10, 5); ctx.fillStyle = C.steel; ctx.fill();
        txt(ctx, 'counts down 167,999 → 0, then fires and reloads', 108, 304, 15, { c: C.dim });
        txt(ctx, 'tick = LOAD + 1 core cycles', 610, 170, 26, { t: true, w: 600, c: C.white });
        txt(ctx, '168,000 cycles at 168 MHz = 1.000 ms', 610, 210, 20, { c: C.steel });
        txt(ctx, 'free-running: switches never touch it', 610, 246, 20, { c: C.steel });
        const y = 440, x0 = 110, gap = 105;
        ctx.strokeStyle = '#59656f'; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x0 + gap * 10.4, y); ctx.stroke();
        for (let k = 0; k <= Math.min(n, 10); k++) {
          const x = x0 + k * gap, a = k === n ? Math.exp(-f * per * 2.5) : 0;
          ctx.fillStyle = k === n ? `rgba(232,37,26,${0.35 + 0.65 * a})` : C.steel;
          ctx.fillRect(x - 1.5, y - 18, 3, 36);
          txt(ctx, `tick ${k}`, x, y + 38, 14, { a: 'center', c: C.steel });
          if (k > 0) { txt(ctx, '1 ms', x - gap / 2, y - 26, 13, { a: 'center', c: C.dim }); }
        }
        const hx = x0 + clamp(n + f, 0, 10.4) * gap;
        ctx.fillStyle = C.red; ctx.fillRect(hx - 1, y - 30, 2, 60);
        caption(ctx, caps, s, dur);
      },
    };
  }

  function machine() {
    const dur = 43, P = 9, STEP = 3.6;
    const steps = [
      'SysTick fires. The hardware pushes R0–R3, R12, LR, PC, xPSR onto A’s stack (and makes room for S0–S15 if A used the FPU).',
      'on_tick(): count the tick, drain the running path’s quanta, wake sleepers. Then pend PendSV.',
      'PendSV pushes R4–R11 and EXC_RETURN, plus S16–S31 if A used the FPU.',
      'A’s stack pointer is saved in A’s control block (TCB).',
      'schedule_next() applies the tick rule and returns B.',
      'B’s saved stack pointer is loaded; its R4–R11 (and S16–S31) are popped.',
      'bx EXC_RETURN: the hardware pops B’s R0–R3, R12, LR, PC, xPSR. B resumes where it stopped.',
      'SysTick was never stopped, so the next tick lands exactly on the grid.',
    ];
    const caps = [
      { s: 0.4, text: 'Under the hood on Cortex-M: three exception priorities make the switch safe.' },
      { s: 4.6, text: 'PendSV is the lowest, so it never interrupts another handler. SysTick sits one level above it, so it can always wake the idle loop.' },
      { s: P + 0.2, text: 'One tick, one switch from A to B, in eight steps: roughly 60 to 100 CPU cycles in all.' },
      { s: P + STEP * 2, text: 'Only callee-saved registers are saved by software; the hardware saves the rest.' },
      { s: P + STEP * 5, text: 'Each task keeps its registers on its own stack, so a switch is just a stack-pointer swap.' },
      { s: P + STEP * 7, text: 'No timer reset, no drift: the switch cost never stretches a tick.' },
    ];
    const REG = ['R0', 'R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R10', 'R11', 'R12', 'SP', 'LR', 'PC', 'xPSR'];
    const HW = ['xPSR', 'PC', 'LR', 'R12', 'R3', 'R2', 'R1', 'R0'];
    const SWF = ['EXC_RET', 'R11', 'R10', 'R9', 'R8', 'R7', 'R6', 'R5', 'R4'];
    const RX = 520, RY = 104, RH = 18, RWD = 220;
    const SA = 800, SB = 1032, SW = 168, ST = 104, WH = 16;
    const regY = (name) => RY + 22 + REG.indexOf(name === 'EXC_RET' ? 'LR' : name) * RH;
    // stack slot geometry (top = high address)
    const slotsA = (() => { let y = ST + 44; const m = {}; HW.forEach((r) => { m['h' + r] = y; y += WH; }); m.fpu = y; y += 40; SWF.forEach((r) => { m['s' + r] = y; y += WH; }); m.end = y; return m; })();
    const slotsB = slotsA;
    return {
      title: 'Under the hood: the switch', dur, caps, draw(ctx, s) {
        header(ctx, 'Under the hood: the switch', null);
        if (s < P) return ladder(ctx, s), caption(ctx, caps, s, dur);
        const st = Math.floor((s - P) / STEP), f = ((s - P) % STEP) / STEP;
        steps.forEach((t, i) => {
          const y = 100 + i * 63, on = i === st, past = i < st;
          ctx.beginPath(); ctx.arc(54, y + 10, 12, 0, 7); ctx.fillStyle = on ? C.red : past ? '#4b565f' : C.line; ctx.fill();
          txt(ctx, String(i + 1), 54, y + 11, 13, { a: 'center', b: 'middle', c: C.white, w: 700 });
          wrap(ctx, t, 400, 15, on ? 600 : 400).forEach((l, j) => txt(ctx, l, 78, y + 15 + j * 19, 15, { c: on ? C.white : past ? C.dim : '#6b7680', w: on ? 600 : 400 }));
        });
        // registers
        rr(ctx, RX, RY, RWD, 22 + REG.length * RH + 34, 10); ctx.fillStyle = C.panel; ctx.fill();
        txt(ctx, 'CPU registers', RX + 12, RY + 16, 14, { w: 600, c: C.white });
        const ownB = (r) => (['R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R10', 'R11'].includes(r) ? st >= 6 || (st === 5 && f > 0.75) : st >= 7 || (st === 6 && f > 0.8));
        REG.forEach((r) => {
          const y = regY(r);
          const owner = r === 'SP' ? (st >= 5 ? 'B' : 'A') : ownB(r) ? 'B' : 'A';
          txt(ctx, r, RX + 14, y + 13, 13, { c: C.steel, w: 600 });
          rr(ctx, RX + 64, y + 2, RWD - 78, RH - 4, 3); ctx.fillStyle = mix(colorOf(owner), 0.55); ctx.fill();
          txt(ctx, r === 'SP' ? `PSP → ${owner}’s stack` : r === 'PC' ? `${owner}’s next instr.` : `${owner}’s value`, RX + 72, y + 13, 12, { c: C.white });
        });
        const fy = RY + 22 + REG.length * RH + 6;
        txt(ctx, 'S0–S31', RX + 14, fy + 15, 13, { c: C.steel, w: 600 });
        rr(ctx, RX + 64, fy + 3, RWD - 78, 16, 3); ctx.fillStyle = mix(colorOf(st >= 6 || (st === 5 && f > 0.7) ? 'B' : 'A'), 0.55); ctx.fill();
        // kernel box
        const ky = 500;
        rr(ctx, RX, ky, RWD, 112, 10); ctx.fillStyle = C.panel; ctx.fill();
        // ICSR.PENDSVSET: set by on_tick, cleared by the hardware when PendSV is taken
        const pend = st === 1 && f >= 0.6;
        ctx.beginPath(); ctx.arc(RX + 21, ky + 93, 6, 0, 7); ctx.fillStyle = pend ? C.red : '#3a2422'; ctx.fill();
        txt(ctx, pend ? 'PendSV pending' : 'PendSV not pending', RX + 34, ky + 97, 12, { c: pend ? C.white : C.dim, w: pend ? 600 : 400 });
        const kl = st === 0 ? ['SysTick exception', 'hardware stacks A', ''] : st === 1 ? ['on_tick()', 'ticks += 1', 'drain quanta, wake sleepers'] : st === 4 ? ['schedule_next()', 'tick rule → next leaf', 'returns B'] : st >= 7 ? ['SysTick: untouched', 'still counting', 'next tick on time'] : st === 2 || st === 3 ? ['PendSV handler', 'lowest priority', 'saving A'] : ['PendSV handler', 'restoring B', ''];
        kl.forEach((l, i) => txt(ctx, l, RX + 14, ky + 24 + i * 22, i === 0 ? 15 : 13, { w: i === 0 ? 700 : 400, c: i === 0 ? C.white : C.steel }));
        // stacks and TCBs
        stack(ctx, SA, 'A', s, st, f);
        stack(ctx, SB, 'B', s, st, f);
        caption(ctx, caps, s, dur);
      },
    };
    function stack(ctx, x, who, s, st, f) {
      const isA = who === 'A', col = colorOf(who);
      txt(ctx, `${who}’s stack`, x + SW / 2, ST - 8, 14, { a: 'center', w: 600, c: col });
      rr(ctx, x, ST, SW, 440, 8); ctx.fillStyle = C.panel; ctx.fill();
      rr(ctx, x + 8, ST + 8, SW - 16, 30, 4); ctx.fillStyle = mix(col, 0.7); ctx.fill();
      txt(ctx, `${who}’s locals`, x + SW / 2, ST + 27, 12, { a: 'center', c: C.white });
      const word = (label, y, alpha, big) => {
        ctx.save(); ctx.globalAlpha = alpha;
        rr(ctx, x + 8, y, SW - 16, big ? 38 : WH - 2, 3); ctx.fillStyle = big ? mix(col, 0.35) : mix(col, 0.5); ctx.fill();
        txt(ctx, label, x + SW / 2, y + (big ? 23 : 11), big ? 12 : 11, { a: 'center', c: C.white, w: 600 });
        ctx.restore();
      };
      const fly = (label, fromX, fromY, toX, toY, k, big) => {
        const e = ease(clamp(k, 0, 1));
        ctx.save(); ctx.globalAlpha = 0.95;
        rr(ctx, lerp(fromX, toX, e), lerp(fromY, toY, e), SW - 16, big ? 38 : WH - 2, 3); ctx.fillStyle = col; ctx.fill();
        txt(ctx, label, lerp(fromX, toX, e) + (SW - 16) / 2, lerp(fromY, toY, e) + (big ? 23 : 11), 11, { a: 'center', c: C.ink, w: 700 });
        ctx.restore();
      };
      const m = slotsA;
      const T = (i, n) => clamp((f * STEP - 0.25 - i * (2.4 / n)) / 0.55, 0, 1);
      if (isA) {
        HW.forEach((r, i) => {
          if (st > 0) word(r, m['h' + r], 1);
          else if (st === 0) { const k = T(i, HW.length); if (k >= 1) word(r, m['h' + r], 1); else if (k > 0) fly(r, RX + 64, regY(r), x + 8, m['h' + r], k); }
        });
        const fpuK = st > 2 ? 1 : st === 2 ? T(0, 10) : 0;
        if (fpuK >= 1) word('S16–S31 (FPU used)', m.fpu, 1, true); else if (fpuK > 0) fly('S16–S31', RX + 64, RY + 22 + REG.length * RH + 6, x + 8, m.fpu, fpuK, true);
        SWF.forEach((r, i) => {
          const k = st > 2 ? 1 : st === 2 ? T(i + 1, 10) : 0;
          if (k >= 1) word(r, m['s' + r], 1); else if (k > 0) fly(r, RX + 64, regY(r), x + 8, m['s' + r], k);
        });
      } else {
        HW.forEach((r, i) => {
          const k = st > 6 ? 1 : st === 6 ? T(i, HW.length) : 0;
          if (k <= 0) word(r, m['h' + r], 1); else if (k < 1) { word(r, m['h' + r], 0.25); fly(r, x + 8, m['h' + r], RX + 64, regY(r), k); } else word(r, m['h' + r], 0.18);
        });
        const fk = st > 5 ? 1 : st === 5 ? T(0, 10) : 0;
        if (fk <= 0) word('S16–S31 (FPU used)', m.fpu, 1, true); else if (fk < 1) { word('', m.fpu, 0.25, true); fly('S16–S31', x + 8, m.fpu, RX + 64, RY + 22 + REG.length * RH + 6, fk, true); } else word('', m.fpu, 0.18, true);
        SWF.forEach((r, i) => {
          const k = st > 5 ? 1 : st === 5 ? T(i + 1, 10) : 0;
          if (k <= 0) word(r, m['s' + r], 1); else if (k < 1) { word(r, m['s' + r], 0.25); fly(r, x + 8, m['s' + r], RX + 64, regY(r), k); } else word(r, m['s' + r], 0.18);
        });
      }
      // TCB
      const ty = 562;
      rr(ctx, x, ty, SW, 40, 8); ctx.fillStyle = C.panel; ctx.fill();
      ctx.lineWidth = 1.5; ctx.strokeStyle = col; ctx.stroke();
      const saved = isA ? st >= 3 && !(st === 3 && f < 0.3) : st < 5;
      txt(ctx, `TCB ${who}   sp = ${saved ? 'saved' : '—'}`, x + 12, ty + 25, 13, { c: C.white, w: 600 });
      if (saved) {
        const sy = m.end;
        ctx.strokeStyle = col; ctx.lineWidth = 2; ctx.setLineDash([4, 3]);
        ctx.beginPath(); ctx.moveTo(x + SW - 6, ty + 4); ctx.lineTo(x + SW + 14, ty - 20); ctx.lineTo(x + SW + 14, sy - 2); ctx.lineTo(x + SW - 6, sy - 2); ctx.stroke(); ctx.setLineDash([]);
      }
      if (!isA && st === 4) { rr(ctx, x - 4, ST - 30, SW + 8, 478, 10); ctx.strokeStyle = C.white; ctx.lineWidth = 2.5; ctx.stroke(); }
    }
    function ladder(ctx, s) {
      const rows = [
        ['Device interrupts', 'UART, ADC, DMA … most urgent', '#c3ccd4'],
        ['SysTick', 'one implemented level above PendSV', C.white],
        ['PendSV', 'the lowest level the chip has', C.red],
      ];
      rows.forEach(([a, b, c], i) => {
        const k = clamp((s - 0.6 - i * 0.7) / 0.6, 0, 1), y = 150 + i * 120;
        ctx.save(); ctx.globalAlpha = k;
        rr(ctx, 300, y, 680, 92, 14); ctx.fillStyle = C.panel; ctx.fill();
        ctx.lineWidth = 2; ctx.strokeStyle = c; ctx.stroke();
        txt(ctx, a, 330, y + 42, 28, { t: true, w: 700, c: C.white });
        txt(ctx, b, 330, y + 72, 17, { c: C.steel });
        txt(ctx, i === 0 ? 'can interrupt everything below' : i === 1 ? 'can interrupt PendSV (and its idle wait)' : 'interrupts nothing: switches only when no handler is active', 960, y + 56, 15, { a: 'right', c: C.dim });
        ctx.restore();
      });
      const k = clamp((s - 3) / 1, 0, 1);
      ctx.save(); ctx.globalAlpha = k;
      txt(ctx, 'more urgent', 250, 196, 15, { a: 'right', c: C.steel });
      ctx.strokeStyle = C.steel; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(240, 480); ctx.lineTo(240, 214); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(232, 226); ctx.lineTo(240, 212); ctx.lineTo(248, 226); ctx.stroke();
      txt(ctx, 'SHPR3 read back in QEMU: SysTick 0xE0, PendSV 0xF0', 300, 540, 17, { c: C.steel });
      ctx.restore();
    }
  }

  function outro() {
    const dur = 15;
    const items = [
      'One timer and a fixed tick grid: the timeline can be computed in advance',
      'Every thread has its own slice, any number of ticks',
      'Group threads: their slots join into one continuous timeline of their own',
      'Groups nest to any depth, with the same rule at every level',
      'Insert threads or whole groups while everything runs',
      'Sleep counts real ticks; a thread that sleeps or yields hands over at once',
      'Cortex-M0 to M33 of any vendor, 32-bit RISC-V, Cortex-A/R; FPU saved on hard-float chips',
    ];
    return {
      title: 'Summary', dur, caps: [], draw(ctx, s) {
        header(ctx, 'What rrkernel gives you', null);
        items.forEach((t, i) => {
          const k = clamp((s - 0.5 - i * 0.9) / 0.5, 0, 1), y = 130 + i * 62;
          ctx.save(); ctx.globalAlpha = k; ctx.translate((1 - k) * 30, 0);
          ctx.strokeStyle = C.red; ctx.lineWidth = 3.5; ctx.lineCap = 'round';
          ctx.beginPath(); ctx.moveTo(62, y - 8); ctx.lineTo(72, y + 2); ctx.lineTo(92, y - 20); ctx.stroke(); ctx.lineCap = 'butt';
          txt(ctx, t, 118, y, 25, { c: C.white, w: 500 });
          ctx.restore();
        });
        const k = clamp((s - 8) / 1, 0, 1);
        ctx.save(); ctx.globalAlpha = k;
        txt(ctx, 'github.com/AhmedBoin/rrkernel', 118, 620, 22, { c: C.steel, w: 600 });
        ctx.restore();
      },
    };
  }

  // --- the programme ------------------------------------------------------------------------
  const G345 = [{ name: 'G', slice: 10, kids: [{ name: 'A', slice: 3 }, { name: 'B', slice: 5 }, { name: 'C', slice: 4 }] }, { name: 'X', slice: 2 }];
  const scenes = [
    intro(),
    grid(),
    sched({
      title: 'Threads take turns', ticks: 18, rate: 1.5,
      spec: [{ name: 'A', slice: 2 }, { name: 'B', slice: 1 }, { name: 'C', slice: 3 }],
      captions: [
        { s: 0.3, text: 'Three threads in a ring. Each gets its own time slice: A 2 ticks, B 1, C 3.' },
        { tau: 2.2, text: 'Each dot is one tick of the slice. A tick spends one dot; an empty row ends the turn.' },
        { tau: 7, text: 'When a slice is used up, the next thread in the ring runs. The red marker is the ring’s cursor.' },
        { tau: 13, text: 'Same order every round, so the whole timeline is known in advance.' },
      ],
    }),
    sched({
      title: 'Insert a thread while it runs', ticks: 22, rate: 1.4,
      spec: [{ name: 'A', slice: 2 }, { name: 'B', slice: 2 }, { name: 'C', slice: 2 }],
      events: [
        { at: 3.5, act: 'spawn', name: 'D', slice: 3 },
        { at: 11.5, act: 'spawn', name: 'E', slice: 1 },
        { at: 17.8, who: 'C', act: 'exit' },
      ],
      captions: [
        { s: 0.3, text: 'A, B and C are running. Now a new thread D is spawned in the middle of B’s turn.' },
        { tau: 3.6, text: 'D is linked right after the cursor, so it runs as soon as B is done: no waiting a whole lap.' },
        { tau: 11.6, text: 'E is inserted the same way, here after B.' },
        { tau: 17.9, text: 'C returns from its function: it is unlinked at once and the ring closes up. O(1).' },
      ],
    }),
    sched({
      title: 'A group: slots join into one timeline', ticks: 48, rate: 2.0, strips: ['G'],
      spec: G345,
      captions: [
        { s: 0.3, text: 'G is a group thread: a 10-tick slot in the main ring, with A 3, B 5 and C 4 inside. X runs between G’s slots.' },
        { tau: 10.2, text: 'When a slot ends, it slides down and joins the end of G’s own timeline.' },
        { tau: 13, text: 'Slot 1 was A3 B5 C2. C was cut with 2 ticks left, and keeps them.' },
        { tau: 22.5, text: 'Slot 2 continues exactly where slot 1 stopped: C2 A3 B5.' },
        { tau: 34, text: 'Joined end to end, G’s slots form one continuous timeline: A3 B5 C4 A3 B5 C4 …' },
        { tau: 46, text: 'Slot 3 = C4 A3 B3, slot 4 = B2 C4 A3 B1. Nobody is skipped, and nobody restarts.' },
      ],
    }),
    sched({
      title: 'A slot longer than its threads', ticks: 30, rate: 1.7, strips: ['G'],
      spec: [{ name: 'G', slice: 8, kids: [{ name: 'A', slice: 2 }, { name: 'B', slice: 3 }] }, { name: 'X', slice: 2 }],
      captions: [
        { s: 0.3, text: 'Here G’s slot is 8 ticks, but A 2 + B 3 is only 5. G simply starts another lap inside the same slot.' },
        { tau: 9, text: 'Slot 1 = A2 B3 A2 B1.' },
        { tau: 19, text: 'Slot 2 = B2 A2 B3 A1: B finishes the 2 ticks it had left.' },
        { tau: 28, text: 'Slot 3 = A1 B3 A2 B2. G’s own timeline is still just A2 B3 A2 B3 …' },
      ],
    }),
    sched({
      title: 'Groups inside groups', ticks: 40, rate: 1.7, strips: ['G', 'H'],
      spec: [{ name: 'X', slice: 2 }, { name: 'G', slice: 6, kids: [{ name: 'P', slice: 2 }, { name: 'H', slice: 3, kids: [{ name: 'Q', slice: 2 }, { name: 'R', slice: 2 }] }] }],
      captions: [
        { s: 0.3, text: 'H is a group inside G. It gets a 3-tick slot of G’s timeline and splits it between Q and R.' },
        { tau: 8.5, text: 'G’s slots join into G’s timeline. Then H’s slots, taken from G’s timeline, join into H’s.' },
        { tau: 20, text: 'H’s timeline is a clean Q2 R2 Q2 R2 …, although its pieces are scattered across real time.' },
        { tau: 32, text: 'The same rule works at every depth. Groups nest as deep as you like.' },
      ],
    }),
    sched({
      title: 'A thread goes to sleep', ticks: 30, rate: 1.6, strips: ['G'],
      spec: [{ name: 'G', slice: 8, kids: [{ name: 'A', slice: 3 }, { name: 'B', slice: 3 }, { name: 'C', slice: 2 }] }, { name: 'X', slice: 2 }],
      events: [{ at: 4.5, who: 'B', act: 'sleep', ticks: 7 }],
      captions: [
        { s: 0.3, text: 'G holds A, B and C. Watch B: halfway through its turn it calls sleep(7).' },
        { tau: 4.6, text: 'The rest of B’s turn passes straight to C, and G keeps its slot. C started mid-tick, so its first tick is short.' },
        { tau: 9, text: 'Sleep counts real ticks, not group time: B is due at tick 11 whatever runs meanwhile.' },
        { tau: 11.2, text: 'B wakes exactly at tick 11 and gets a full 3-tick turn.' },
        { tau: 20, text: 'G’s timeline carries on: A, B, C in order, with no gap where B slept.' },
      ],
    }),
    sched({
      title: 'Everyone asleep', ticks: 26, rate: 1.5, strips: ['G'],
      spec: [{ name: 'G', slice: 6, kids: [{ name: 'A', slice: 2 }, { name: 'B', slice: 2 }] }, { name: 'X', slice: 2 }],
      events: [
        { at: 8.4, who: 'B', act: 'sleep', ticks: 9 },
        { at: 9.5, who: 'A', act: 'sleep', ticks: 10 },
        { at: 13.5, who: 'X', act: 'sleep', ticks: 4 },
      ],
      captions: [
        { s: 0.3, text: 'In G’s second slot, B sleeps, and then A sleeps too.' },
        { tau: 9.6, text: 'G has nobody left to run, so it hands back the rest of its slot at once. X takes over.' },
        { tau: 13.6, text: 'Now X sleeps too. Nothing can run, so the CPU waits in wfi (low power). The timer keeps ticking.' },
        { tau: 17.1, text: 'At tick 17, B and X wake exactly on time. G comes back with a fresh, full 6-tick slot.' },
      ],
    }),
    sched({
      title: 'Giving the turn away: yield_now()', ticks: 13, rate: 1.3,
      spec: [{ name: 'A', slice: 3 }, { name: 'B', slice: 3 }, { name: 'C', slice: 3 }],
      events: [{ at: 1.5, who: 'A', act: 'yield' }],
      captions: [
        { s: 0.3, text: 'A has nothing more to do this turn, so it calls yield_now().' },
        { tau: 1.6, text: 'Its turn ends immediately and B takes over. B’s first tick is partial, because ticks stay on the grid.' },
        { tau: 7.2, text: 'Next time round, A gets a full 3-tick turn again.' },
      ],
    }),
    machine(),
    outro(),
  ];
  let total = 0;
  scenes.forEach((sc) => { sc.start = total; total += sc.dur; });

  function render(ctx, T) {
    T = clamp(T, 0, total - 1e-6);
    let i = scenes.findIndex((sc) => T < sc.start + sc.dur);
    if (i < 0) i = scenes.length - 1;
    const sc = scenes[i], s = T - sc.start;
    ctx.fillStyle = C.bg; ctx.fillRect(0, 0, W, H);
    sc.draw(ctx, s);
    const fade = Math.max(i > 0 ? clamp(1 - s / 0.4, 0, 1) : 0, clamp(1 - (sc.dur - s) / 0.4, 0, 1));
    if (fade > 0) { ctx.fillStyle = `rgba(22,25,28,${fade})`; ctx.fillRect(0, 0, W, H); }
    ctx.fillStyle = '#2a3136'; ctx.fillRect(0, H - 4, W, 4);
    ctx.fillStyle = C.red; ctx.fillRect(0, H - 4, W * T / total, 4);
    return i;
  }

  // --- the player -------------------------------------------------------------------------------
  const cv = document.getElementById('cv');
  const ctx = cv.getContext('2d');
  const exportMode = /[?&]export\b/.test(location.search);
  const $ = (id) => document.getElementById(id);
  let t = 0, playing = false, speed = 1, lastTs = 0, scale = 1, active = -1;

  function size() {
    if (exportMode) { cv.width = 1920; cv.height = 1080; scale = 1.5; return; }
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.min(1920, Math.round(cv.clientWidth * dpr));
    cv.width = w; cv.height = Math.round(w * 9 / 16); scale = w / W;
  }
  function frame() {
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    const i = render(ctx, t);
    if (exportMode) return;
    $('time').textContent = `${mmss(t)} / ${mmss(total)}`;
    $('seek').value = String(t);
    if (i !== active) {
      active = i;
      document.querySelectorAll('#chapters button').forEach((b, j) => b.setAttribute('aria-current', j === i ? 'true' : 'false'));
    }
  }
  const mmss = (v) => `${Math.floor(v / 60)}:${String(Math.floor(v % 60)).padStart(2, '0')}`;
  function loop(ts) {
    if (playing) {
      t += Math.min(0.1, (ts - lastTs) / 1000) * speed;
      if (t >= total) { t = total; setPlaying(false); }
      frame();
    }
    lastTs = ts;
    requestAnimationFrame(loop);
  }
  function setPlaying(p) {
    playing = p;
    if (p && t >= total - 0.01) t = 0;
    $('play').textContent = p ? 'Pause' : 'Play';
    $('play').setAttribute('aria-label', p ? 'Pause' : 'Play');
  }
  function seek(v) { t = clamp(v, 0, total); frame(); }

  window.__video = { duration: total, fps: 30, render: (T) => { t = T; frame(); } };

  if (!exportMode) {
    $('seek').max = String(total);
    $('chapters').innerHTML = scenes.map((sc, i) => `<button type="button" data-i="${i}" aria-current="false"><span>${mmss(sc.start)}</span>${sc.title}</button>`).join('');
    $('chapters').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) seek(scenes[+b.dataset.i].start + 0.01); });
    $('play').addEventListener('click', () => setPlaying(!playing));
    $('back').addEventListener('click', () => seek(t - 5));
    $('fwd').addEventListener('click', () => seek(t + 5));
    $('seek').addEventListener('input', (e) => seek(+e.target.value));
    $('speed').addEventListener('change', (e) => { speed = +e.target.value; });
    $('full').addEventListener('click', () => { const el = $('stage'); (document.fullscreenElement ? document.exitFullscreen() : el.requestFullscreen()).catch(() => {}); });
    cv.addEventListener('click', () => setPlaying(!playing));
    document.addEventListener('keydown', (e) => {
      if (e.target.closest && e.target.closest('input,select')) return;
      if (e.key === ' ') { e.preventDefault(); setPlaying(!playing); }
      if (e.key === 'ArrowRight') seek(t + 5);
      if (e.key === 'ArrowLeft') seek(t - 5);
    });
    const ro = new ResizeObserver(() => { size(); frame(); });
    ro.observe(cv);
    const hot = window.claude && window.claude.hot;
    if (hot) { hot.snapshot(() => ({ t })); }
    const start = (d) => { if (d && typeof d.t === 'number') t = clamp(d.t, 0, total); size(); frame(); requestAnimationFrame(loop); };
    if (hot && hot.ready) hot.ready(start); else start(hot && hot.data);
  } else { size(); }
  const fonts = ['600 30px "Inter Tight"', '700 30px "Inter Tight"', '400 20px Inter', '500 20px Inter', '600 20px Inter', '700 20px Inter'];
  window.__video.ready = Promise.all(fonts.map((f) => document.fonts.load(f))).catch(() => {}).then(() => { size(); frame(); });
}
