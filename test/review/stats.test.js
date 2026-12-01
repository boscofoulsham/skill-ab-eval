// Review: statistics checked against independent reference values computed
// with SciPy 1.18 (scipy.stats.fisher_exact) and statsmodels
// (proportion_confint method="wilson", confint_proportions_2indep
// method="newcomb"), and exact rational arithmetic for Fisher boundaries.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareArms, wilson, newcombeDiff, fisherExact, runsNeeded } from '../../src/stats.js';
import { summarize } from '../../src/runner.js';
import { badge } from '../../src/report.js';

// [name, passA, nA, passB, nB, aLow, aHigh, bLow, bHigh, dLow, dHigh, p]
const REF = [
  ["n=1 each",0,1,1,1,0,0.7934506856227627,0.2065493143772374,1,-0.12210872068194178,1,1],
  ["all-pass",10,10,10,10,0.7224672001371106,1,0.7224672001371106,1,-0.27753279986288937,0.27753279986288937,1],
  ["all-fail",0,12,0,12,0,0.24249400665524096,0,0.24249400665524096,-0.24249400665524096,0.24249400665524096,1],
  ["unequal n",7,23,15,17,0.1560402445321402,0.5086575626875921,0.6566364940511411,0.9671202262362073,0.27355416177732167,0.7488285074075369,0.000364769663991021],
  ["readme demo",11,30,24,30,0.2187392080610071,0.5448643634520512,0.6269430358685175,0.9049489282271013,0.18493218201953393,0.6147081125766074,0.0014305830891172976],
];

for (const [name, passA, nA, passB, nB, aLow, aHigh, bLow, bHigh, dLow, dHigh, p] of REF) {
  test(`[stats-ref] ${name}: Wilson, Newcombe and Fisher match SciPy/statsmodels to 1e-9`, () => {
    const c = compareArms({ passA, nA, passB, nB });
    const close = (x, y, what) => assert.ok(Math.abs(x - y) < 1e-9, `${what}: got ${x}, want ${y}`);
    close(c.a.low, aLow, 'A low');
    close(c.a.high, aHigh, 'A high');
    close(c.b.low, bLow, 'B low');
    close(c.b.high, bHigh, 'B high');
    close(c.diff.low, dLow, 'diff low');
    close(c.diff.high, dHigh, 'diff high');
    close(c.p, p, 'fisher p');
  });
}

test('[stats-ref] verdicts on the hand-made datasets never overstate', () => {
  assert.equal(compareArms({ passA: 0, nA: 1, passB: 1, nB: 1 }).verdict, 'too-small');
  assert.equal(compareArms({ passA: 10, nA: 10, passB: 10, nB: 10 }).verdict, 'ceiling');
  assert.equal(compareArms({ passA: 0, nA: 12, passB: 0, nB: 12 }).verdict, 'ceiling');
  assert.equal(compareArms({ passA: 7, nA: 23, passB: 15, nB: 17 }).verdict, 'better');
  assert.equal(compareArms({ passA: 0, nA: 0, passB: 5, nB: 5 }).verdict, 'no-data');
});

test('[stats-1] Fisher p exactly 0.05 (1/20 in exact arithmetic) must NOT be called significant', () => {
  // Exact p for these tables is 1/20 (checked with Python fractions). Float
  // summation gives 0.04999999999999994, which passes `p < 0.05`.
  for (const [passA, nA, passB, nB] of [[4, 6, 19, 19], [2, 4, 12, 12], [2, 4, 0, 12]]) {
    const c = compareArms({ passA, nA, passB, nB });
    assert.ok(!['better', 'worse'].includes(c.verdict), `${passA}/${nA} vs ${passB}/${nB}: verdict "${c.verdict}" with p=${c.p} (exact 0.05): ${c.message}`);
  }
});

test('[stats-2] runsNeeded matches the Fleiss (no continuity correction) formula', () => {
  // Independent: n = (z_a*sqrt(2*pbar*qbar) + z_b*sqrt(pA qA + pB qB))^2 / d^2
  const ref = (pA, pB) => {
    const za = 1.959963984540054, zb = 0.8416212335729143, pb = (pA + pB) / 2;
    return Math.ceil((za * Math.sqrt(2 * pb * (1 - pb)) + zb * Math.sqrt(pA * (1 - pA) + pB * (1 - pB))) ** 2 / (pA - pB) ** 2);
  };
  for (const [a, b] of [[0.37, 0.8], [0.5, 0.6], [0, 0.2], [0.9, 1]]) assert.equal(runsNeeded(a, b), ref(a, b));
  assert.equal(runsNeeded(0.5, 0.6), 388); // textbook value for 50% vs 60%, 80% power
});

test('[stats-3] bad counts are rejected, not silently computed', () => {
  assert.throws(() => wilson(3, 2));
  assert.throws(() => wilson(-1, 2));
  assert.throws(() => wilson(1.5, 2));
  assert.throws(() => fisherExact(1, -1, 0, 0));
  assert.equal(Number.isNaN(newcombeDiff(1, 0, 1, 1).diff), true);
});

// Build runs for summarize(): A = 15 pass + 15 fail; B = 15 pass + 15 errors.
function differentialErrorRuns() {
  const runs = [];
  for (let i = 0; i < 30; i++) runs.push({ task: 't', arm: 'A', rep: i + 1, status: i < 15 ? 'pass' : 'fail', timedOut: false, tokens: null, costUsd: null, wallMs: 1 });
  for (let i = 0; i < 30; i++) runs.push({ task: 't', arm: 'B', rep: i + 1, status: i < 15 ? 'pass' : 'error', error: 'error_during_execution', timedOut: false, tokens: null, costUsd: null, wallMs: 1 });
  return runs;
}

test('[stats-4] errors concentrated in arm B must not turn into a green "better" badge', () => {
  // Same 15 successes per arm out of 30 attempts. B's other 15 attempts
  // crashed (e.g. error_during_execution / codex turn.failed, which a bloated
  // skill can cause). Dropping them makes B look like 15/15 = 100%.
  const summary = summarize(differentialErrorRuns(), ['t']);
  const results = { dry_run: false, summary, runs: differentialErrorRuns(), warnings: [] };
  const b = badge(results);
  assert.notEqual(b.color, 'brightgreen', `badge "${b.message}" is green although B succeeded on 15/30 attempts like A`);
  assert.notEqual(summary.comparison.verdict, 'better', summary.comparison.message);
});
