// Builder tests for the round-2 review fixes: contamination sources (rules,
// @imports, skill body in CLAUDE.md, near-copies), ABBA batching and the
// batch-pair guard, the login check, random seeds and kept-folder paths.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmp, write } from './helpers.js';
import { detectSkill, preflightContamination, findNearCopies, findGlobalCopies, parseImports, similarity } from '../src/skill.js';
import { buildSchedule, effectiveConcurrency, summarize } from '../src/runner.js';
import { badge } from '../src/report.js';

const BIN = fileURLToPath(new URL('../bin/skill-ab.js', import.meta.url));
const cli = (cwd, args, env = {}) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 60_000 });

const SKILL = '---\nname: careful-coder\ndescription: Read the tests first.\n---\nRead the tests before changing code.\n';
const INSTR = 'Read the tests before changing code.\nNever edit test files.\n';

function skills() {
  const src = write(tmp(), { 'sk/SKILL.md': SKILL, 'instr/CLAUDE.md': INSTR });
  return { sk: detectSkill(path.join(src, 'sk')), instr: detectSkill(path.join(src, 'instr', 'CLAUDE.md')) };
}

test('parseImports: plain, escaped spaces, home paths; skips code spans, fences, quotes and emails', () => {
  const text = '@a.md\nsee @docs/b\\ c.md and `@code.md` and "@quoted.md" mail me@x.com\n```\n@fenced.md\n```\n~~~\n@tilde.md\n~~~\n@~/h.md';
  assert.deepEqual(parseImports(text), ['a.md', 'docs/b c.md', '~/h.md']);
});

test('preflight: instructions in .claude/rules (any depth) are refused', () => {
  const { instr } = skills();
  const fx = write(tmp(), { 'a.txt': 'x', '.claude/rules/team/careful.md': `# Rules\n\n${INSTR}` });
  const p = preflightContamination(instr, fx);
  assert.equal(p.length, 1);
  assert.match(p[0], /\.claude\/rules\/team\/careful\.md already contains the instructions under test \(a \.claude\/rules file\)/);
  // a .md outside .claude/rules that nothing imports is not loaded: fine
  assert.deepEqual(preflightContamination(instr, write(tmp(), { 'docs/careful.md': INSTR })), []);
});

test('preflight: follows @imports from CLAUDE.md up to four hops, relative to the importing file', () => {
  const { instr } = skills();
  const four = write(tmp(), { 'CLAUDE.md': '@d1/one.md', 'd1/one.md': '@../d2/two.md', 'd2/two.md': '@three.md', 'd2/three.md': '@four.md', 'd2/four.md': INSTR });
  const p = preflightContamination(instr, four);
  assert.equal(p.length, 1, p.join('\n'));
  assert.match(p[0], /^d2\/four\.md already contains the instructions under test \(imported by d2\/three\.md\)/);
  // five hops: Claude Code stops at four, so this file never loads
  const five = write(tmp(), { 'CLAUDE.md': '@1.md', '1.md': '@2.md', '2.md': '@3.md', '3.md': '@4.md', '4.md': '@5.md', '5.md': INSTR });
  assert.deepEqual(preflightContamination(instr, five), []);
  // an import inside a code span is not an import
  assert.deepEqual(preflightContamination(instr, write(tmp(), { 'CLAUDE.md': 'see `@docs/c.md`', 'docs/c.md': INSTR })), []);
  // cycles don't hang
  assert.deepEqual(preflightContamination(instr, write(tmp(), { 'CLAUDE.md': '@a.md', 'a.md': '@CLAUDE.md' })), []);
});

test('preflight: a SKILL.md body pasted into CLAUDE.md, a rules file or an import is refused', () => {
  const { sk } = skills();
  for (const files of [
    { 'CLAUDE.md': '# Project\n\nRead the tests\nbefore changing code.\n' },
    { '.claude/rules/x.md': 'Read the tests before changing code.' },
    { 'AGENTS.md': '@docs/x.md', 'docs/x.md': 'Read the tests before changing code.' },
  ]) {
    const p = preflightContamination(sk, write(tmp(), files));
    assert.equal(p.length, 1, JSON.stringify(files));
    assert.match(p[0], /already contains the body of skill "careful-coder"/);
  }
  assert.deepEqual(preflightContamination(sk, write(tmp(), { 'CLAUDE.md': 'Read the tests.' })), []);
});

test('near-copies: a renamed, slightly edited SKILL.md is flagged; unrelated skills are not', () => {
  const { sk } = skills();
  const edited = SKILL.replace('careful-coder', 'careful-coder-v1').replace('changing code', 'changing any code');
  assert.ok(similarity(edited, SKILL) >= 0.8);
  const fx = write(tmp(), { '.claude/skills/old/SKILL.md': edited, '.claude/skills/other/SKILL.md': '---\nname: other\ndescription: Commit messages.\n---\nUse the imperative mood.\n' });
  const w = findNearCopies(sk, fx);
  assert.equal(w.length, 1);
  assert.match(w[0], /\.claude\/skills\/old\/SKILL\.md looks like a slightly edited copy of skill "careful-coder" \(\d+% similar\)/);
  assert.deepEqual(preflightContamination(sk, fx), [], 'near-copies warn, they do not refuse');
});

test('user level: ~/.claude/rules, imports from ~/.claude/CLAUDE.md, near-copies and the skill body are found', () => {
  const { sk, instr } = skills();
  const home = write(tmp(), { '.claude/rules/careful.md': INSTR });
  assert.deepEqual(findGlobalCopies(instr, 'claude', home), [path.join(home, '.claude/rules/careful.md')]);
  const home2 = write(tmp(), { '.claude/CLAUDE.md': '@~/notes/x.md', 'notes/x.md': INSTR });
  assert.deepEqual(findGlobalCopies(instr, 'claude', home2), [fs.realpathSync(path.join(home2, 'notes/x.md'))]);
  const home3 = write(tmp(), { '.claude/skills/old/SKILL.md': SKILL.replace('careful-coder', 'old').replace('changing code', 'changing any code'), '.claude/CLAUDE.md': 'Read the tests before changing code.' });
  assert.deepEqual(findGlobalCopies(sk, 'claude', home3).sort(), [path.join(home3, '.claude/CLAUDE.md'), path.join(home3, '.claude/skills/old')].sort());
  assert.deepEqual(findGlobalCopies(sk, 'claude', write(tmp(), { '.claude/rules/x.md': 'Unrelated.' })), []);
});

test('schedule: ABBA order, batch size capped to give 10+ pairs, pairs hold the same jobs', () => {
  const tasks = [{ id: 'a' }, { id: 'b' }];
  assert.equal(effectiveConcurrency(10, 10), 1);
  assert.equal(effectiveConcurrency(25, 8), 2);
  assert.equal(effectiveConcurrency(200, 8), 8);
  assert.equal(effectiveConcurrency(6, 4), 4, 'fewer than 10 runs per arm: 10 pairs is out of reach, keep the requested size');
  for (let seed = 0; seed < 50; seed++) {
    const jobs = buildSchedule(tasks, 10, seed, 10); // 20 runs per arm -> batches of 2 -> 10 pairs
    const batches = [];
    for (const j of jobs) (batches[j.batch] ||= []).push(j);
    assert.equal(batches.length, 20);
    const firsts = [];
    for (let i = 0; i < batches.length; i += 2) {
      assert.ok(batches[i].length <= 2);
      assert.notEqual(batches[i][0].arm, batches[i + 1][0].arm);
      firsts.push(batches[i][0].arm);
    }
    for (let k = 1; k < firsts.length; k++) assert.notEqual(firsts[k], firsts[k - 1], `seed ${seed}: pairs must alternate AB, BA, AB, ...`);
  }
});

test('fewer than 10 A/B batch pairs: a significant result is not better/worse and the badge stays grey', () => {
  const runs = (pairs) => {
    const out = [];
    for (let i = 0; i < 12; i++) {
      const pair = i % pairs;
      out.push({ task: 't', arm: 'A', status: 'fail', batch: 2 * pair }, { task: 't', arm: 'B', status: 'pass', batch: 2 * pair + 1 });
    }
    return out;
  };
  const few = summarize(runs(3), ['t']);
  assert.equal(few.batchPairs, 3);
  assert.equal(few.comparison.verdict, 'few-batches');
  assert.match(few.comparison.message, /only 3 A\/B batch pair/);
  const b = badge({ dry_run: false, summary: few, runs: runs(3), warnings: [] });
  assert.equal(b.color, 'lightgrey');
  assert.match(b.message, /too few batches/);
  const many = summarize(runs(12), ['t']);
  assert.equal(many.comparison.verdict, 'better');
  assert.equal(badge({ dry_run: false, summary: many, runs: runs(12), warnings: [] }).color, 'brightgreen');
});

// A stub `claude` on PATH that answers `auth status` like a logged-out
// Claude Code 2.1.333 and logs any other call.
function stubOnPath(dir, loggedIn) {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const p = path.join(bin, 'claude');
  fs.writeFileSync(p, `#!${process.execPath}
const fs = require('fs');
const a = process.argv.slice(2);
if (a[0] === 'auth' && a[1] === 'status') { console.log(JSON.stringify({ loggedIn: ${loggedIn}, authMethod: '${loggedIn ? 'claude.ai' : 'none'}' }, null, 2)); process.exit(${loggedIn ? 0 : 1}); }
fs.appendFileSync(process.env.STUB_LOG, 'run\\n');
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', num_turns: 1, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } }));
`);
  fs.chmodSync(p, 0o755);
  return bin;
}

function loginProject(loggedIn) {
  const d = write(tmp(), { 'fx/a.txt': 'x', 'sk/SKILL.md': SKILL, 'skill-ab.yml': 'tasks:\n  - id: t\n    prompt: do it\n    fixture: fx\n    graders:\n      - type: regex\n        pattern: ok\n' });
  const bin = stubOnPath(d, loggedIn);
  const log = path.join(d, 'log.txt');
  const r = cli(d, ['run', '--skill', 'sk', '--n', '1', '--out', 'out'], { PATH: `${bin}${path.delimiter}${process.env.PATH}`, STUB_LOG: log, HOME: tmp() });
  return { r, runs: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').length : 0 };
}

test('login check: a logged-out claude stops the run before any agent session', () => {
  const { r, runs } = loginProject(false);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(runs, 0);
  assert.match(r.stderr, /`claude` is not logged in .*claude auth login.*No agent runs were started/);
});

test('login check: a logged-in claude goes ahead', () => {
  const { r, runs } = loginProject(true);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(runs, 2);
});

test('seed: random by default and printed; --seed repeats the run exactly', () => {
  const d = tmp();
  assert.equal(cli(d, ['init']).status, 0);
  write(d, { 'sk/SKILL.md': SKILL });
  const a = cli(d, ['run', '--skill', 'sk', '--dry-run', '--n', '3', '--out', 'a']);
  const b = cli(d, ['run', '--skill', 'sk', '--dry-run', '--n', '3', '--out', 'b']);
  const seedOf = (r) => Number(r.stdout.match(/seed (\d+) \(pass --seed \1 to repeat this run order\)/)[1]);
  const ra = JSON.parse(fs.readFileSync(path.join(d, 'a', 'results.json'), 'utf8'));
  assert.equal(ra.seed, seedOf(a));
  assert.notEqual(seedOf(a), seedOf(b), 'two default seeds in a row should differ');
  const again = cli(d, ['run', '--skill', 'sk', '--dry-run', '--n', '3', '--seed', String(seedOf(a)), '--out', 'c']);
  assert.doesNotMatch(again.stdout, /pass --seed/);
  const rc = JSON.parse(fs.readFileSync(path.join(d, 'c', 'results.json'), 'utf8'));
  const key = (r) => r.runs.map((x) => `${x.task}${x.arm}${x.rep}${x.batch}${x.status}`).join();
  assert.equal(key(rc), key(ra));
});

test('--keep-workdirs prints every kept folder', () => {
  const d = tmp();
  assert.equal(cli(d, ['init']).status, 0);
  write(d, { 'sk/SKILL.md': SKILL });
  const r = cli(d, ['run', '--skill', 'sk', '--dry-run', '--n', '1', '--tasks', 'answer', '--keep-workdirs', '--out', 'o']);
  assert.equal(r.status, 0, r.stderr);
  const res = JSON.parse(fs.readFileSync(path.join(d, 'o', 'results.json'), 'utf8'));
  try {
    assert.equal(res.keptWorkdirs.length, 2);
    for (const k of res.keptWorkdirs) assert.ok(r.stdout.includes(`  ${k}\n`), `${k} not printed`);
  } finally {
    for (const k of res.keptWorkdirs) fs.rmSync(k, { recursive: true, force: true });
  }
});
