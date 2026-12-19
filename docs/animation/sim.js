// A line-for-line JavaScript model of rrkernel's scheduler (src/scheduler.rs, src/ring.rs,
// src/trampoline.rs), used to drive the animation. Every timeline the animation shows is
// produced by these functions, not drawn by hand. test.js checks this model against the
// kernel's own unit-test sequences (nested_scheduling_invariants).
(function (root) {
  'use strict';

  function makeKernel() {
    const K = { ticks: 0, current: null, root: null, nodes: [], switches: 0 };
    K.root = node(K, 'group', 'root', 0x7fffffff, true);
    return K;
  }

  function node(K, kind, name, slice, isRoot) {
    const n = {
      id: K.nodes.length, kind, name, slice, remaining: slice, state: 'Ready',
      parent: null, next: null, prev: null, head: null, cursor: null,
      yielded: false, deadline: 0, born: 0, isRoot: !!isRoot,
    };
    K.nodes.push(n);
    return n;
  }

  // --- ring.rs --------------------------------------------------------------------
  function insertAfter(anchor, n) {
    if (!anchor) { n.next = n; n.prev = n; return; }
    n.next = anchor.next; n.prev = anchor; anchor.next.prev = n; anchor.next = n;
  }
  function unlink(n) {
    const next = n.next, prev = n.prev;
    if (next === n) { n.next = n.prev = null; return null; }
    prev.next = next; next.prev = prev; n.next = n.prev = null;
    return next;
  }
  const notRunnable = (n) => n.state === 'Dead' || n.state === 'Blocked';
  function nextRunnable(from) {
    if (!from) return null;
    let p = from.next;
    while (p && notRunnable(p)) {
      p = p.next;
      if (p === from) return notRunnable(from) ? null : from;
    }
    return p || null;
  }
  const firstRunnableFrom = (from) => (!from || !notRunnable(from)) ? from : nextRunnable(from);

  // --- scheduler.rs ---------------------------------------------------------------
  const isLinked = (n) => !!n && !!n.next;
  const runnable = (n) => !!n && !(n.state === 'Dead' || n.state === 'Blocked');
  function arm(n) { if (n.remaining === 0) n.remaining = Math.max(1, n.slice); return n.remaining; }

  function resumeChild(g) {
    const head = g.head;
    if (!head) return null;
    const cur = g.cursor;
    if (runnable(cur) && isLinked(cur) && cur.parent === g) return cur;
    if (isLinked(cur)) { const n = nextRunnable(cur); if (n) return n; }
    return firstRunnableFrom(head);
  }

  function descendAndArm(top) {
    if (!runnable(top)) return null;
    let p = top, steps = 0;
    let leaf = null;
    search: for (;;) {
      if (++steps > 10000) return null;
      if (runnable(p)) {
        if (p.kind !== 'group') { leaf = p; break search; }
        const child = resumeChild(p);
        if (child) { p = child; continue; }
      }
      for (;;) {
        if (p === top || ++steps > 10000) return null;
        const parent = p.parent;
        if (!parent) return null;
        const next = p.next;
        if (isLinked(next) && next !== resumeChild(parent)) { p = next; continue search; }
        p = parent;
      }
    }
    let n = leaf;
    for (;;) {
      arm(n);
      if (n === top) break;
      const parent = n.parent;
      if (!parent) break;
      parent.cursor = n;
      n = parent;
    }
    return leaf;
  }

  function advanceFrom(group) {
    for (let depth = 0; group && depth < 1000; depth++) {
      const head = group.head;
      if (isLinked(head)) {
        const cur = group.cursor;
        const start = (isLinked(cur) && cur.parent === group && cur.next) ? cur.next : head;
        let p = start;
        for (;;) {
          if (runnable(p)) {
            const leaf = descendAndArm(p);
            if (leaf) { group.cursor = p; return leaf; }
          }
          p = p.next;
          if (!isLinked(p) || p === start) break;
        }
      }
      const parent = group.parent;
      if (parent) group.remaining = 0;
      group = parent;
    }
    return null;
  }

  function outermostExhausted(n) {
    let found = null;
    for (let p = n; p && p.parent; p = p.parent) if (p.remaining === 0) found = p;
    return found;
  }

  function pickNextLeaf(K, cur) {
    const rootN = K.root;
    if (!cur) {
      const leaf = descendAndArm(resumeChild(rootN));
      return leaf || advanceFrom(rootN);
    }
    const yielded = cur.yielded;
    cur.yielded = false;
    if (yielded || !runnable(cur)) cur.remaining = 0;
    const z = outermostExhausted(cur);
    if (!z) return cur;
    for (let n = cur; n && n !== z; n = n.parent) {
      if (n.remaining === 0 && n.parent) {
        const next = nextRunnable(n);
        if (next && next.parent === n.parent) n.parent.cursor = next;
      }
    }
    return advanceFrom(z.parent || rootN);
  }

  function drainCurrentPath(K) {
    for (let n = K.current; n && n.parent; n = n.parent) n.remaining = Math.max(0, n.remaining - 1);
  }

  function walkTree(first, f) {
    if (!isLinked(first)) return;
    let p = first;
    do {
      f(p);
      if (p.kind === 'group') walkTree(p.head, f);
      p = p.next;
    } while (p && p !== first);
  }

  function wakeExpired(K) {
    const now = K.ticks;
    walkTree(K.root.head, (p) => {
      if (p.state === 'Blocked' && p.deadline !== 0 && now >= p.deadline) {
        p.state = 'Ready'; p.deadline = 0;
      }
    });
  }

  // Returns the leaf to run, or null for idle (the port then sleeps in `wfi`).
  function scheduleNext(K) {
    let cur = K.current;
    if (cur && !isLinked(cur)) { cur = null; K.current = null; }
    const next = pickNextLeaf(K, cur);
    if (!next || !isLinked(next)) return null;
    if (next !== cur) {
      if (cur && cur.state === 'Running') cur.state = 'Ready';
      K.current = next;
      K.switches++;
    }
    next.state = 'Running';
    return next;
  }

  function onTick(K) { K.ticks++; drainCurrentPath(K); wakeExpired(K); }

  // `insert_child`: right after the parent's cursor.
  function insertChild(K, parent, n) {
    n.parent = parent;
    const cur = parent.cursor;
    const anchor = (isLinked(cur) && cur.parent === parent) ? cur : parent.head;
    insertAfter(isLinked(anchor) ? anchor : null, n);
    if (!parent.head) parent.head = n;
    if (!parent.cursor) parent.cursor = n;
  }

  // Test-style construction: link `kids` into a ring owned by `parent`, cursor at the first.
  function attach(parent, kids) {
    kids.forEach((c, i) => { c.parent = parent; insertAfter(i === 0 ? null : kids[i - 1], c); });
    parent.head = kids[0]; parent.cursor = kids[0];
  }

  // --- the blocking calls ----------------------------------------------------------
  function sleepTicks(K, ticks) { // block_for_ticks
    const me = K.current;
    if (!me) return;
    me.deadline = K.ticks + ticks;
    me.state = 'Blocked';
  }
  function yieldNow(K) { if (K.current) K.current.yielded = true; }
  function exitTask(K) { // trampoline::exit_task
    const me = K.current;
    if (!me) return;
    me.state = 'Dead';
    const succ = unlink(me);
    const parent = me.parent;
    if (parent) {
      if (parent.head === me) parent.head = succ;
      if (parent.cursor === me) parent.cursor = succ;
    }
    K.current = null;
  }

  // --- a scripted run ----------------------------------------------------------------
  // `events`: [{at, who, act, ...}] fired at the first moment >= `at` when `who` is running
  // (`who` omitted: fires at `at` whatever runs, like an interrupt or another core).
  // act: 'sleep' {ticks} | 'yield' | 'exit' | 'spawn' {name, slice, kind, parent}
  // Returns segments [{t0, t1, leaf}] (leaf null = idle) and snapshots for drawing.
  function run(K, totalTicks, events) {
    events = (events || []).map((e) => Object.assign({ done: false }, e));
    const segs = [], snaps = [], marks = [];
    let t = 0, running = null;
    const byName = (nm) => K.nodes.find((n) => n.name === nm);
    const snap = () => snaps.push({
      t, running: running ? running.name : null,
      nodes: K.nodes.map((n) => ({
        name: n.name, kind: n.kind, slice: n.slice, remaining: n.remaining, state: n.state,
        deadline: n.deadline, linked: isLinked(n) || n.isRoot, parent: n.parent ? n.parent.name : null,
        cursor: n.cursor ? n.cursor.name : null,
        kids: n.kind === 'group' ? ringOrder(n) : null, born: n.born,
      })),
    });
    const push = (t0, t1, leaf) => {
      if (t1 <= t0) return;
      const last = segs[segs.length - 1];
      if (last && last.t1 === t0 && last.leaf === leaf) last.t1 = t1;
      else segs.push({ t0, t1, leaf });
    };
    const dispatch = () => { running = scheduleNext(K); snap(); };
    dispatch();
    while (t < totalTicks - 1e-9) {
      const nextTick = Math.floor(t + 1e-9) + 1;
      const due = events.filter((e) => !e.done && e.at < nextTick - 1e-9 &&
        (!e.who || (running && running.name === e.who)))
        .sort((a, b) => a.at - b.at)[0];
      if (due) {
        const at = Math.max(due.at, t);
        push(t, at, running ? running.name : null);
        t = at; due.done = true;
        apply(due);
        dispatch();
        continue;
      }
      push(t, nextTick, running ? running.name : null);
      t = nextTick;
      onTick(K);
      dispatch();
    }
    return { segs, snaps, marks, K };

    function apply(e) {
      const who = running ? running.name : null;
      if (e.act === 'sleep') { sleepTicks(K, e.ticks); marks.push({ t, who, act: 'sleep', until: K.ticks + e.ticks }); }
      else if (e.act === 'yield') { yieldNow(K); marks.push({ t, who, act: 'yield' }); }
      else if (e.act === 'exit') { exitTask(K); marks.push({ t, who, act: 'exit' }); }
      else if (e.act === 'spawn') {
        const n = node(K, e.kind || 'leaf', e.name, e.slice);
        n.born = t;
        insertChild(K, e.parent ? byName(e.parent) : K.root, n);
        marks.push({ t, who: e.name, act: 'spawn' });
      }
    }
  }

  function ringOrder(g) {
    const out = [];
    if (!isLinked(g.head)) return out;
    let p = g.head;
    do { out.push(p.name); p = p.next; } while (p && p !== g.head);
    return out;
  }

  // Build a tree from a nested spec: [{name, slice, kids:[...]}].
  function build(spec) {
    const K = makeKernel();
    const mk = (parent, list) => {
      const nodes = list.map((s) => node(K, s.kids ? 'group' : 'leaf', s.name, s.slice));
      attach(parent, nodes);
      list.forEach((s, i) => { if (s.kids) mk(nodes[i], s.kids); });
    };
    mk(K.root, spec);
    return K;
  }

  const api = { makeKernel, node, attach, insertChild, onTick, scheduleNext, run, build, ringOrder };
  if (typeof module !== 'undefined') module.exports = api; else root.RRSim = api;
})(typeof window !== 'undefined' ? window : globalThis);
