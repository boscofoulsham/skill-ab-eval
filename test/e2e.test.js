// End-to-end: run the real CLI the way the README says, against the init
// example project, with the fake agent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmp, write } from './helpers.js';
import { fingerprint } from '../src/fixture.js';

const BIN = fileURLToPath(new URL('../bin/skill-ab.js', import.meta.url));
const cli = (cwd, args, env = {}) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...env } });

function project() {
  const d = tmp();
  const r = cli(d, ['init']);
  assert.equal(r.status, 0, r.stderr);
  write(d, { 'my-skill/SKILL.md': '---\nname: careful-coder\ndescription: Read the tests first.\n---\nRead the tests first.\n' });
  return d;
}

test('init then run --dry-run: table, results.json, report.md, badge', () => {
  const d = project();
  const before = fingerprint(path.join(d, 'skill-ab-fixtures'));
  const r = cli(d, ['run', '--skill', './my-skill', '--dry-run', '--n', '4', '--out', 'out']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /DRY RUN/);
  assert.match(r.stdout, /pass rate \[95% CI\]/);
  assert.match(r.stdout, /Verdict: /);
  assert.match(r.stdout, /Badge:\s+!\[skill-ab-eval \(dry run\)/);
  const results = JSON.parse(fs.readFileSync(path.join(d, 'out', 'results.json'), 'utf8'));
  assert.equal(results.runs.length, 24);
  assert.equal(results.dry_run, true);
  assert.ok(results.badge.url.startsWith('https://img.shields.io/badge/skill--ab--eval%20%28dry%20run%29-'));
  assert.ok(results.runs.every((x) => x.status !== 'error'), JSON.stringify(results.runs.filter((x) => x.status === 'error')[0]));
  // The example tasks' dry_run.solve commands really make graders pass.
  for (const id of ['fix-bug', 'changelog', 'answer']) {
    assert.ok(results.runs.some((x) => x.task === id && x.status === 'pass'), `${id} never passed`);
  }
  assert.match(fs.readFileSync(path.join(d, 'out', 'report.md'), 'utf8'), /# skill-ab-eval report/);
  assert.match(fs.readFileSync(path.join(d, 'out', 'badge.md'), 'utf8'), /img\.shields\.io/);
  assert.equal(fingerprint(path.join(d, 'skill-ab-fixtures')), before);

  // report command re-renders from results.json
  const rep = cli(d, ['report', 'out/results.json']);
  assert.equal(rep.status, 0, rep.stderr);
  assert.match(rep.stdout, /Verdict: /);
});

test('same seed, same dry-run numbers', () => {
  const d = project();
  const a = cli(d, ['run', '--skill', 'my-skill', '--dry-run', '--n', '3', '--seed', '7', '--json']);
  const b = cli(d, ['run', '--skill', 'my-skill', '--dry-run', '--n', '3', '--seed', '7', '--json']);
  assert.equal(a.status, 0, a.stderr);
  const pa = JSON.parse(a.stdout);
  const pb = JSON.parse(b.stdout);
  assert.deepEqual(pa.runs.map((x) => x.status), pb.runs.map((x) => x.status));
  assert.deepEqual(pa.summary.comparison, pb.summary.comparison);
  // default output folder is timestamped and never overwritten
  const dirs = fs.readdirSync(path.join(d, 'skill-ab-results'));
  assert.equal(dirs.length, 2);
});

test('refuses to write into a non-empty --out without --force', () => {
  const d = project();
  write(d, { 'out/keep.txt': 'mine' });
  const r = cli(d, ['run', '--skill', 'my-skill', '--dry-run', '--n', '1', '--out', 'out']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /already has files in it; pass --force/);
  assert.equal(fs.readFileSync(path.join(d, 'out', 'keep.txt'), 'utf8'), 'mine');
  const f = cli(d, ['run', '--skill', 'my-skill', '--dry-run', '--n', '1', '--out', 'out', '--force']);
  assert.equal(f.status, 0, f.stderr);
  assert.equal(fs.readFileSync(path.join(d, 'out', 'keep.txt'), 'utf8'), 'mine');
});

test('--tasks filter, codex agent, and bad input errors', () => {
  const d = project();
  const r = cli(d, ['run', '--skill', 'my-skill', '--dry-run', '--n', '2', '--tasks', 'answer', '--agent', 'codex', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const res = JSON.parse(r.stdout);
  assert.deepEqual([...new Set(res.runs.map((x) => x.task))], ['answer']);
  assert.equal(res.agent, 'codex');

  const cases = [
    [['run', '--dry-run'], /--skill <path> is required/],
    [['run', '--skill', 'nope', '--dry-run'], /--skill path not found/],
    [['run', '--skill', 'my-skill', '--agent', 'gemini'], /--agent must be claude or codex/],
    [['run', '--skill', 'my-skill', '--n', '0'], /--n must be a whole number/],
    [['run', '--skill', 'my-skill', '--tasks', 'zzz'], /unknown task id/],
    [['run', '--skill', 'my-skill', '--config', 'missing.yml'], /config not found/],
    [['run', '--skill', 'my-skill', '--bogus'], /Unknown option/],
    [['frobnicate'], /unknown command/],
  ];
  for (const [args, re] of cases) {
    const x = cli(d, args);
    assert.equal(x.status, 1, args.join(' '));
    assert.match(x.stderr, re, args.join(' '));
  }
});

test('all runs erroring exits 2 and says why', () => {
  const d = project();
  const r = cli(d, ['run', '--skill', 'my-skill', '--dry-run', '--n', '1', '--tasks', 'answer'], { SKILL_AB_FAKE_MODE: 'error' });
  assert.equal(r.status, 2);
  assert.match(r.stdout, /No graded runs/);
  assert.match(r.stdout, /errored\. They count as failures above\. First error: Authentication error/);
});

test('init refuses to overwrite, --help and --version work', () => {
  const d = project();
  const r = cli(d, ['init']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Not overwriting/);
  assert.match(cli(d, ['--help']).stdout, /skill-ab-eval run --skill/);
  assert.equal(cli(d, ['--version']).stdout.trim(), '0.1.0');
});
