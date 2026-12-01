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
  assert.equal(b.url, 'https://img.shields.io/badge/skill--ab-%2B70%20pts%20pass%20rate%2C%20--20%25%20tokens%2C%20n%3D20%2Farm-brightgreen');
  assert.ok(b.markdown.startsWith('![skill-ab: +70 pts'));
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
  assert.equal(badge(r).label, 'skill-ab (dry run)');
  assert.match(terminalReport(r), /^DRY RUN/);
  assert.match(markdownReport(r), /\*\*Dry run\.\*\*/);
});

test('errored runs are excluded from n and reported', () => {
  const r = fakeResults({ passA: 4, passB: 18, n: 20, errorsB: 3 });
  assert.equal(r.summary.B.graded, 20);
  assert.equal(r.summary.B.errors, 3);
  assert.match(terminalReport(r), /3 run\(s\) errored and were left out.*Authentication error/);
  assert.match(markdownReport(r), /## Errors\n\n- t1 B#21: Authentication error/);
});

test('markdown report has verdict, CI, method and per-task table', () => {
  const md = markdownReport(fakeResults({ passA: 10, passB: 11, n: 20 }));
  assert.match(md, /\*\*Verdict:\*\* No clear difference/);
  assert.match(md, /\| Pass rate \[95% Wilson CI\] \| 10\/20  50% \[30%-70%\]/);
  assert.match(md, /Fisher exact test p = 1\.000/);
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
