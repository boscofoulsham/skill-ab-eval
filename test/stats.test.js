import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wilson, newcombeDiff, fisherExact, median, mean, runsNeeded, compareArms } from '../src/stats.js';

const close = (a, b, tol = 1e-4) => assert.ok(Math.abs(a - b) < tol, `${a} != ${b}`);

test('wilson matches scipy binomtest(...).proportion_ci(method="wilson")', () => {
  // Reference values computed with SciPy 1.x.
  let ci = wilson(0, 10);
  close(ci.low, 0);
  close(ci.high, 0.27753279986288926);
  ci = wilson(8, 10);
  close(ci.low, 0.4901624715366418);
  close(ci.high, 0.9433178485456248);
  ci = wilson(81, 263);
  close(ci.low, 0.2552885198782742);
  close(ci.high, 0.36620957698280004);
  ci = wilson(20, 20);
  close(ci.low, 0.8388748419471808);
  close(ci.high, 1);
});

test('wilson handles n=0 and rejects bad counts', () => {
  assert.deepEqual({ low: wilson(0, 0).low, high: wilson(0, 0).high }, { low: 0, high: 1 });
  assert.throws(() => wilson(3, 2), RangeError);
  assert.throws(() => wilson(-1, 2), RangeError);
  assert.throws(() => wilson(1.5, 2), RangeError);
});

test('newcombe hybrid score interval matches Newcombe (1998) worked example', () => {
  // 56/70 vs 48/80: difference 0.2, 95% CI 0.0524 to 0.3339 (method 10).
  const d = newcombeDiff(56, 70, 48, 80);
  close(d.diff, 0.2);
  close(d.low, 0.0524, 1e-3);
  close(d.high, 0.3339, 1e-3);
});

test('fisher exact two-sided matches scipy.stats.fisher_exact', () => {
  close(fisherExact(8, 2, 1, 5), 0.034965034965034975, 1e-9);
  close(fisherExact(3, 1, 1, 3), 0.48571428571428565, 1e-9);
  close(fisherExact(5, 0, 0, 5), 0.007936507936507938, 1e-9);
  close(fisherExact(17, 3, 12, 8), 0.15518744551002617, 1e-9);
  assert.equal(fisherExact(0, 0, 0, 0), 1);
  assert.equal(fisherExact(5, 0, 5, 0), 1); // nobody failed: no evidence either way
});

test('fisher exact is symmetric in arm order', () => {
  close(fisherExact(8, 2, 1, 5), fisherExact(1, 5, 8, 2), 1e-12);
});

test('median, mean, runsNeeded', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(median([]), null);
  assert.equal(median([null, 5]), 5);
  assert.equal(mean([1, 2, 3]), 2);
  assert.equal(mean([]), null);
  // Classic textbook figure: 50% -> 70% needs ~93 per group (80% power, alpha 0.05).
  assert.equal(runsNeeded(0.5, 0.7), 93);
  assert.equal(runsNeeded(0.5, 0.5), null);
});

test('compareArms: clear win is called better', () => {
  const c = compareArms({ passA: 2, nA: 20, passB: 15, nB: 20 });
  assert.equal(c.verdict, 'better');
  assert.ok(c.p < 0.05);
  assert.match(c.message, /higher by 65 points \(95% CI \+/);
});

test('compareArms: clear loss is called worse', () => {
  const c = compareArms({ passA: 18, nA: 20, passB: 5, nB: 20 });
  assert.equal(c.verdict, 'worse');
});

test('compareArms: small n with a modest gap is "too small to tell"', () => {
  const c = compareArms({ passA: 2, nA: 5, passB: 4, nB: 5 });
  assert.equal(c.verdict, 'too-small');
  assert.match(c.message, /Too small to tell/);
  assert.ok(c.plan.perArm > 5);
});

test('compareArms: small n but overwhelming result is still significant', () => {
  const c = compareArms({ passA: 0, nA: 5, passB: 5, nB: 5 });
  assert.equal(c.verdict, 'better');
});

test('compareArms: enough runs, no difference', () => {
  const c = compareArms({ passA: 10, nA: 20, passB: 11, nB: 20 });
  assert.equal(c.verdict, 'no-clear-difference');
  assert.match(c.message, /No clear difference/);
  assert.ok(c.diff.low < 0 && c.diff.high > 0);
});

test('compareArms: CI excludes zero but Fisher does not -> leaning, not significant', () => {
  const c = compareArms({ passA: 6, nA: 15, passB: 12, nB: 15 });
  assert.equal(c.verdict, 'no-clear-difference');
  assert.match(c.message, /Leaning better, but not significant/);
});

test('compareArms: everything passes is a ceiling, not a result', () => {
  const c = compareArms({ passA: 20, nA: 20, passB: 20, nB: 20 });
  assert.equal(c.verdict, 'ceiling');
});

test('compareArms: no data', () => {
  assert.equal(compareArms({ passA: 0, nA: 0, passB: 3, nB: 5 }).verdict, 'no-data');
});

test('p exactly at alpha is not significant; just under is', async () => {
  const { isSignificant } = await import('../src/stats.js');
  assert.equal(isSignificant(0.04999999999999994), false);
  assert.equal(isSignificant(0.05), false);
  assert.equal(isSignificant(0.0499), true);
  assert.equal(isSignificant(NaN), false);
});

test('compareWithErrors: errors count as fails; both readings must agree for a verdict', async () => {
  const { compareWithErrors } = await import('../src/stats.js');
  const arm = (runs, passes, errors) => ({ runs, passes, errors, graded: runs - errors });
  // no errors: same as compareArms on all runs
  assert.equal(compareWithErrors(arm(20, 2, 0), arm(20, 15, 0)).verdict, 'better');
  // B's errors hide failures: graded says better, all-runs says no difference -> inconclusive
  const c = compareWithErrors(arm(30, 15, 0), arm(30, 15, 15));
  assert.equal(c.verdict, 'errors-disagree');
  assert.equal(c.a.p, 0.5);
  assert.equal(c.b.p, 0.5);
  // errors in both arms but the result holds either way
  const d = compareWithErrors(arm(22, 2, 2), arm(22, 18, 2));
  assert.equal(d.verdict, 'better');
  assert.match(d.message, /Errored runs count as failures: A 2, B 2/);
  // every run in one arm errored
  assert.equal(compareWithErrors(arm(5, 0, 5), arm(5, 3, 0)).verdict, 'no-data');
});

test('wording: no double negatives, p<0.001 written once', () => {
  const c = compareArms({ passA: 19, nA: 20, passB: 1, nB: 20 });
  assert.match(c.message, /lower by 90 points \(95% CI -/);
  assert.match(c.message, /Fisher exact p<0\.001/);
  const t = compareArms({ passA: 1, nA: 5, passB: 4, nB: 5 });
  assert.match(t.message, /including no change at all|leaves out zero/);
});
