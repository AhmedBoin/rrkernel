// Checks sim.js against the sequences asserted in src/scheduler.rs (nested_scheduling_invariants).
// Run: node docs/animation/test.js
const S = require('./sim.js');
let fail = 0;
const perTick = (segs, from, to) => {
  const out = [];
  for (let k = from; k < to; k++) {
    const s = segs.find((g) => g.t0 <= k + 0.5 && k + 0.5 < g.t1);
    out.push(s ? (s.leaf || '-') : '?');
  }
  return out.join('');
};
const expand = (spec) => spec.match(/[A-Z-]\d+/g).map((x) => x[0].repeat(+x.slice(1))).join('');
function check(name, got, want) {
  const ok = got === want;
  if (!ok) fail++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}\n     got  ${got}${ok ? '' : `\n     want ${want}`}`);
}

// 10-tick group over 3, 5, 4 with a level-1 sibling X of 1 tick.
{
  const K = S.build([{ name: 'G', slice: 10, kids: [{ name: 'A', slice: 3 }, { name: 'B', slice: 5 }, { name: 'C', slice: 4 }] }, { name: 'X', slice: 1 }]);
  const r = S.run(K, 44, []);
  check('group 10 over [3,5,4]', perTick(r.segs, 0, 44), expand('A3B5C2X1C2A3B5X1C4A3B3X1B2C4A3B1X1'));
}
// 8-tick group over 2, 3.
{
  const K = S.build([{ name: 'G', slice: 8, kids: [{ name: 'A', slice: 2 }, { name: 'B', slice: 3 }] }, { name: 'X', slice: 1 }]);
  const r = S.run(K, 27, []);
  check('group 8 over [2,3]', perTick(r.segs, 0, 27), expand('A2B3A2B1X1B2A2B3A1X1A1B3A2B2X1'));
}
// A leaf and a nested group inserted into a running group, right after its cursor.
{
  const K = S.build([{ name: 'G', slice: 6, kids: [{ name: 'A', slice: 2 }, { name: 'B', slice: 2 }] }]);
  const r = S.run(K, 13, [
    { at: 0.5, act: 'spawn', name: 'N', slice: 1, parent: 'G' },
    { at: 0.5, act: 'spawn', name: 'I', slice: 2, kind: 'group', parent: 'G' },
    { at: 0.5, act: 'spawn', name: 'D', slice: 1, parent: 'I' },
    { at: 0.5, act: 'spawn', name: 'E', slice: 1, parent: 'I' },
  ]);
  // ids 1,4,5,3,2 = A,D,E,N,B
  check('insert leaf + group on the fly', perTick(r.segs, 1, 13), 'ADENBBAADENB');
}
// A child that sleeps hands its turn to its sibling, and the group keeps its window.
{
  const K = S.build([{ name: 'G', slice: 6, kids: [{ name: 'A', slice: 3 }, { name: 'B', slice: 3 }] }, { name: 'X', slice: 1 }]);
  const r = S.run(K, 9, [{ at: 1.0, who: 'A', act: 'sleep', ticks: 20 }]);
  // A runs 1 tick, then B gets a fresh 3, then the group's remaining 2 ticks go to B again? No:
  // G has 6: A1, B3, then A is asleep so B runs on (B re-armed) for the 2 ticks left, then X.
  check('sleeping child keeps the group window', perTick(r.segs, 0, 9), 'ABBBBBXBB');
}
process.exitCode = fail ? 1 : 0;
