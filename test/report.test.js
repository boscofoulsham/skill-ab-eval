import { test } from 'node:test';
import assert from 'node:assert/strict';
import { badge, shieldsEscape, markdownReport, terminalReport } from '../src/report.js';
import { summarize } from '../src/runner.js';

function fakeResults({ passA, passB, n, tokA = 1000, tokB = 800, dry = false, errorsB = 0 }) {
  const runs = [];
  for (let i = 0; i < n; i++) runs.push({ task: 't1', arm: 'A', rep: i + 1, status: i < passA ? 'pass' : 'fail', tokens: { total: tokA }, costUsd: 0.01, wallMs: 1000, timedOut: false });
  for (let i = 0; i < n; i++) runs.push({ task: 't1', arm: 'B', rep: i + 1, status: i < passB ? 'pass' : 'fail', tokens: { total: tokB }, costUsd: 0.008, wallMs: 900, timedOut: false });
  for (let i = 0; i < errorsB; i++) runs.push({ task: 't1', arm: 'B', rep: n + i + 1, status: 'error', error: 'Authentication error', tokens: null, costUsd: null, wallMs: 10, timedOut: false });
  return { tool: 'skill-ab', created_at: '2026-12-01T00:00:00.000Z', dry_run: dry, agent: 'claude', skill: { names: ['my-skill'], kind: 'skill' }, n, seed: 1, tasks: [{ id: 't1' }], warnings: [], runs, summary: summarize(runs, ['t1']) };
}

test('shields escaping: dashes, underscores, spaces, parens, percent, plus', () => {
  assert.equal(shieldsEscape('skill-ab'), 'skill--ab');
  assert.equal(shieldsEscape('a_b c'), 'a__b%20c');
  assert.equal(shieldsEscape('+18 pts, -22%'), '%2B18%20pts%2C%20--22%25');
  assert.equal(shieldsEscape('(dry run)'), '%28dry%20run%29');
});

test('badge for a significant win is green with points, tokens and n', () => {
  const b = badge(fakeResults({ passA: 4, passB: 18, n: 20 }));
  assert.equal(b.color, 'brightgreen');
  assert.equal(b.message, '+70 pts pass rate, -20% tokens, n=20/arm');
  assert.equal(b.url, 'https://img.shields.io/badge/skill--ab--eval-%2B70%20pts%20pass%20rate%2C%20--20%25%20tokens%2C%20n%3D20%2Farm-brightgreen');
  assert.ok(b.markdown.startsWith('![skill-ab-eval: +70 pts'));
});

test('badge never looks like a win when it is not one', () => {
  const small = badge(fakeResults({ passA: 2, passB: 4, n: 5 }));
  assert.equal(small.color, 'lightgrey');
  assert.match(small.message, /\(too few runs\)$/);
  const ns = badge(fakeResults({ passA: 10, passB: 12, n: 20 }));
  assert.equal(ns.color, 'lightgrey');
  assert.match(ns.message, /\(not significant\)$/);
  const worse = badge(fakeResults({ passA: 18, passB: 3, n: 20 }));
  assert.equal(worse.color, 'red');
  assert.match(worse.message, /^-75 pts/);
});

test('dry-run badge and reports are labelled as dry runs', () => {
  const r = fakeResults({ passA: 4, passB: 18, n: 20, dry: true });
  assert.equal(badge(r).label, 'skill-ab-eval (dry run)');
  assert.match(terminalReport(r), /^DRY RUN/);
  assert.match(markdownReport(r), /\*\*Dry run\.\*\*/);
});

test('errored runs count as fails in the headline, are shown separately, and can block a colour', () => {
  const r = fakeResults({ passA: 4, passB: 18, n: 20, errorsB: 3 });
  assert.equal(r.summary.B.runs, 23);
  assert.equal(r.summary.B.graded, 20);
  assert.equal(r.summary.B.errors, 3);
  // B 18/23 vs A 4/20 is still clearly better either way: green, with the error count on the badge.
  const b = badge(r);
  assert.equal(b.color, 'brightgreen');
  assert.match(b.message, /n=20\/arm, 3 errored$/);
  const t = terminalReport(r);
  assert.match(t, /pass rate \[95% CI\]\s+4\/20 .*18\/23/);
  assert.match(t, /errors left out\s+4\/20 .*18\/20/);
  assert.match(t, /3 run\(s\) errored\. They count as failures above\. First error: Authentication error/);
  assert.match(markdownReport(r), /## Errors\n\n- t1 B#21: Authentication error/);
});

test('errors only in arm B: dropping them would look like a win, so no colour', () => {
  const runs = [];
  for (let i = 0; i < 30; i++) runs.push({ task: 't', arm: 'A', rep: i + 1, status: i < 15 ? 'pass' : 'fail' });
  for (let i = 0; i < 30; i++) runs.push({ task: 't', arm: 'B', rep: i + 1, status: i < 15 ? 'pass' : 'error', error: 'x' });
  const r = { dry_run: false, runs, warnings: [], tasks: [{ id: 't' }], skill: { names: ['s'], kind: 'skill' }, summary: summarize(runs, ['t']) };
  assert.equal(r.summary.comparison.graded.verdict, 'better');
  assert.equal(r.summary.comparison.verdict, 'errors-disagree');
  const b = badge(r);
  assert.equal(b.color, 'lightgrey');
  assert.match(b.message, /\(inconclusive: errors\)$/);
  assert.match(r.summary.comparison.message, /Inconclusive because of errors \(A: 0, B: 15/);
});

test('a run whose fixture changed gets an "invalid" badge', () => {
  const r = fakeResults({ passA: 4, passB: 18, n: 20 });
  r.fixture_changed = ['/x/fx'];
  assert.equal(badge(r).message, 'invalid run (fixture changed)');
  assert.equal(badge(r).color, 'lightgrey');
  assert.match(markdownReport(r), /Not valid/);
  assert.match(terminalReport(r), /ERROR: fixture changed/);
});

test('markdown report has verdict, CI, method and per-task table', () => {
  const md = markdownReport(fakeResults({ passA: 10, passB: 11, n: 20 }));
  assert.match(md, /\*\*Verdict:\*\* No clear difference/);
  assert.match(md, /\| Pass rate, errors count as fails \[95% Wilson CI\] \| 10\/20  50% \[30%-70%\]/);
  assert.match(md, /Fisher exact test p=1\.000/);
  assert.match(md, /\| t1 \| 10\/20 \| 11\/20 \| 0 \| 0 \|/);
  assert.match(md, /do not generalise/);
});

test('tokens not reported (e.g. agent without usage) are shown as such and left off the badge', () => {
  const r = fakeResults({ passA: 4, passB: 18, n: 20 });
  for (const run of r.runs) run.tokens = null;
  r.summary = summarize(r.runs, ['t1']);
  assert.equal(badge(r).message, '+70 pts pass rate, n=20/arm');
  assert.match(terminalReport(r), /median tokens\s+not reported/);
});

test('no planning hint when nothing was graded', () => {
  const runs = [{ task: 't', arm: 'A', rep: 1, status: 'error', error: 'auth' }, { task: 't', arm: 'B', rep: 1, status: 'error', error: 'auth' }];
  const r = { dry_run: false, runs, warnings: [], tasks: [{ id: 't' }], skill: { names: ['s'], kind: 'skill' }, n: 1, summary: summarize(runs, ['t']) };
  assert.equal(r.summary.comparison.verdict, 'no-data');
  assert.doesNotMatch(terminalReport(r), /Planning/);
  assert.doesNotMatch(markdownReport(r), /To reliably detect/);
  assert.equal(badge(r).message, 'no graded runs');
});

test('tokens, cost and wall time cover errored runs too; the badge shows tokens only when every run reported them', () => {
  const run = (arm, status, total, extra = {}) => ({ task: 't1', arm, rep: 1, status, tokens: total === null ? null : { total }, costUsd: total === null ? null : total / 1e6, wallMs: 1000, timedOut: false, ...extra });
  const runs = [];
  for (let i = 0; i < 20; i++) runs.push(run('A', i < 2 ? 'pass' : 'fail', 10_000));
  // B: 10 cheap passes, 10 errors that burned 500k tokens each.
  for (let i = 0; i < 10; i++) runs.push(run('B', 'pass', 1_000));
  for (let i = 0; i < 10; i++) runs.push(run('B', 'error', 500_000, { error: 'Prompt is too long' }));
  const s = summarize(runs, ['t1']);
  assert.equal(s.B.tokensMedian, 250_500);
  assert.equal(s.B.tokensReported, 20);
  assert.ok(Math.abs(s.B.costTotalUsd - 5.01) < 1e-9);
  assert.equal(s.tokensComplete, true);
  const res = { dry_run: false, agent: 'claude', skill: { names: ['x'], kind: 'skill' }, n: 20, seed: 1, tasks: [{ id: 't1' }], warnings: [], runs, summary: s };
  // Leaving the errored runs out, B is cheaper (-90%): the two readings point
  // opposite ways, so neither goes on the badge; the report says why.
  assert.equal(s.tokensAgree, false);
  assert.ok(Math.abs(s.tokensChangeGraded - -0.9) < 1e-9);
  assert.doesNotMatch(badge(res).message, /tokens/);
  assert.match(terminalReport(res), /\+2405% median tokens per run.*Not on the badge: leaving errored runs out, the change is -90%/);
  // Same direction both ways (the errors cost about what a pass does): on the badge.
  const agree = runs.map((r) => (r.status === 'error' ? { ...r, tokens: { total: 1_200 } } : r));
  const s3 = summarize(agree, ['t1']);
  assert.equal(s3.tokensAgree, true);
  assert.match(badge({ ...res, runs: agree, summary: s3 }).message, /-89% tokens/);

  // A timeout in arm B reports no tokens: the change stays in the report, off the badge.
  runs[runs.length - 1] = run('B', 'fail', null, { timedOut: true, wallMs: 600_000 });
  const s2 = summarize(runs, ['t1']);
  assert.equal(s2.tokensComplete, false);
  assert.equal(s2.B.tokensReported, 19);
  const res2 = { ...res, summary: s2 };
  assert.doesNotMatch(badge(res2).message, /tokens/);
  assert.match(terminalReport(res2), /19\/20 runs/);
  assert.match(terminalReport(res2), /Not on the badge: tokens were reported for 20\/20 runs in A and 19\/20 in B/);
  assert.match(markdownReport(res2), /Total cost/);
});

test('with errored runs, the badge token figure is the change closer to zero (errors cannot inflate a saving)', () => {
  // Reviewer's round-5 probe shape: finished B runs ~1% cheaper, cheap early errors pull B's all-runs median down.
  const runs = [];
  for (let i = 0; i < 20; i++) runs.push({ task: 't1', arm: 'A', rep: i + 1, status: i < 4 ? 'pass' : 'fail', tokens: { total: 1000 }, costUsd: 0.01, wallMs: 1000, timedOut: false });
  for (let i = 0; i < 20; i++) runs.push({ task: 't1', arm: 'B', rep: i + 1, status: i < 18 ? 'pass' : 'fail', tokens: { total: 990 }, costUsd: 0.01, wallMs: 1000, timedOut: false });
  for (let i = 0; i < 25; i++) runs.push({ task: 't1', arm: 'B', rep: 21 + i, status: 'error', error: 'died early', tokens: { total: 100 }, costUsd: 0.001, wallMs: 10, timedOut: false });
  const r = { tool: 'skill-ab', created_at: '2026-12-01T00:00:00.000Z', dry_run: false, agent: 'claude', skill: { names: ['s'], kind: 'skill' }, n: 20, seed: 1, tasks: [{ id: 't1' }], warnings: [], runs, summary: summarize(runs, ['t1']) };
  assert.ok(r.summary.tokensChange < -0.5, `all-runs change should be a big "saving" here, got ${r.summary.tokensChange}`);
  const m = badge(r).message;
  const tok = m.match(/([+-]\d+)% tokens/);
  if (tok) assert.ok(Math.abs(Number(tok[1])) <= 1, `badge token figure must not exceed the finished-runs change, got: ${m}`);
});
