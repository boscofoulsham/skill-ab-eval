// Round-3 independent review (Gate 2). New attacks on the round-1/round-2
// fixes, with extra care on the statistics:
//   stats         - the p = 0.05 boundary (exact fractions), CI vs test, display
//   errors        - errors per arm, exhaustively; what the badge's token figure is computed from
//   contamination - places Claude Code / Codex load a skill or instructions that the preflight skips,
//                   and ways one run can reach another run (or the original repo)
// Tests that fail document findings in ../../../skill-ab.review3.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmp, write, fakeAgentBin, cli, readLog, results, SKILL_MD } from './helpers.js';
import { fisherExact, isSignificant, compareArms, compareWithErrors, newcombeDiff } from '../../src/stats.js';
import { badge, terminalReport } from '../../src/report.js';

const TASK = (graders = '      - type: regex\n        pattern: ok\n', extra = '') => `${extra}tasks:\n  - id: t\n    prompt: do it\n    fixture: fx\n    graders:\n${graders}`;
const INSTR = '# careful-coder\n\nRead the tests before changing code.\nNever edit test files.\n';
const LOG_AGENT = 'log("run " + cwd); emit("ok");';

function project(fixtureFiles, extra = { 'my-skill/SKILL.md': SKILL_MD }, yml = TASK()) {
  const d = tmp('skill-ab-r3-');
  write(d, { ...Object.fromEntries(Object.entries(fixtureFiles).map(([k, v]) => [`fx/${k}`, v])), ...extra, 'skill-ab.yml': yml });
  fs.mkdirSync(path.join(d, 'home'));
  return d;
}

function assertRefusedOrWarned(r, logFile, what) {
  const launched = readLog(logFile).length;
  const refused = r.status !== 0 && launched === 0;
  const warned = /already contains|installed for your user|arm A would not|skill-free|looks like|AGENTS\.override/i.test(r.stderr);
  assert.ok(refused || warned, `${what}: no refusal and no warning; ${launched} agent run(s) launched, exit ${r.status}.\nstderr:\n${r.stderr}`);
}

// ---------------- stats: the p = 0.05 boundary ----------------

// Tables whose exact two-sided Fisher p is exactly 1/20 (checked with Python
// fractions.Fraction and math.comb; /tmp/r3-scripts/exact.py). [xA, nA, xB, nB].
const EXACT_1_20 = [[0, 1, 19, 19], [0, 2, 12, 14], [0, 2, 19, 23], [1, 2, 38, 38], [2, 2, 4, 23]];
// Balanced tables with exact p just under 1/20 (0.04999223 and 0.04997072).
const JUST_BELOW = [[5, 32, 13, 32], [7, 43, 16, 43]];

test('[r3-stats-1] exact p = 1/20 is never significant; exact p just under 1/20 is (control)', () => {
  for (const [xA, nA, xB, nB] of EXACT_1_20) {
    const p = fisherExact(xB, nB - xB, xA, nA - xA);
    assert.ok(Math.abs(p - 0.05) < 1e-12, `${xA}/${nA} vs ${xB}/${nB}: p=${p}`);
    assert.equal(isSignificant(p), false, `${xA}/${nA} vs ${xB}/${nB}: exact p is 1/20 but called significant`);
    assert.ok(!['better', 'worse'].includes(compareArms({ passA: xA, nA, passB: xB, nB }).verdict));
  }
  for (const [xA, nA, xB, nB] of JUST_BELOW) {
    const p = fisherExact(xB, nB - xB, xA, nA - xA);
    assert.equal(isSignificant(p), true, `${xA}/${nA} vs ${xB}/${nB}: exact p < 1/20 but not significant (p=${p})`);
  }
});

test('[r3-stats-2] balanced arms up to 120 runs: a significant Fisher result never has a Newcombe CI that crosses 0 (control)', () => {
  let bad = 0;
  for (let n = 1; n <= 120; n++) {
    for (let xA = 0; xA <= n; xA++) {
      for (let xB = 0; xB <= n; xB++) {
        const p = fisherExact(xB, n - xB, xA, n - xA);
        if (!isSignificant(p)) continue;
        const d = newcombeDiff(xB, n, xA, n);
        if (d.low <= 0 && d.high >= 0) bad++;
      }
    }
  }
  assert.equal(bad, 0);
});

test('[r3-stats-3] a significant result must not print "p=0.050" (README: "A p-value at exactly 0.05 is not counted as significant")', () => {
  // 5/32 vs 13/32: exact p = 0.04999223, significant, verdict "better".
  const c = compareArms({ passA: 5, nA: 32, passB: 13, nB: 32 });
  assert.equal(c.verdict, 'better');
  assert.doesNotMatch(c.message, /p=0\.050\b/, `significant verdict printed with a p that reads as 0.05: ${c.message}`);
});

// ---------------- errors per arm ----------------

const VRANK = { worse: -1, better: 1 };
const rank = (v) => VRANK[v] || 0;

test('[r3-err-1] exhaustive, 10-14 runs per arm, every pass/fail/error split: coloured only when both readings agree; turning a B pass into a B error never raises B; a B error can only give "better" when errors-as-fails already says so', () => {
  const arm = (p, f, e) => ({ runs: p + f + e, graded: p + f, passes: p, errors: e });
  let checked = 0;
  for (let R = 10; R <= 14; R++) {
    const splits = [];
    for (let p = 0; p <= R; p++) for (let e = 0; p + e <= R; e++) splits.push([p, R - p - e, e]);
    for (const a of splits) {
      for (const b of splits) {
        const A = arm(...a);
        const B = arm(...b);
        const c = compareWithErrors(A, B, { batchPairs: R });
        checked++;
        if (c.verdict === 'better' || c.verdict === 'worse') {
          assert.equal(c.verdict, compareArms({ passA: A.passes, nA: A.runs, passB: B.passes, nB: B.runs }).verdict);
          if (A.graded && B.graded) assert.equal(c.verdict, compareArms({ passA: A.passes, nA: A.graded, passB: B.passes, nB: B.graded }).verdict);
          assert.ok(badge({ summary: { A, B, comparison: c, tokensChange: null } }).color !== 'lightgrey');
        } else {
          assert.equal(badge({ summary: { A, B, comparison: c, tokensChange: null } }).color, 'lightgrey', JSON.stringify({ a, b, v: c.verdict }));
        }
        // B pass -> B error: B can't do better than before.
        if (b[0] > 0) {
          const worseB = arm(b[0] - 1, b[1], b[2] + 1);
          assert.ok(rank(compareWithErrors(A, worseB, { batchPairs: R }).verdict) <= rank(c.verdict), JSON.stringify({ a, b }));
        }
        // B fail -> B error leaves the errors-as-fails reading unchanged, so it
        // can only produce "better" when that reading was already "better".
        // (It CAN turn "errors-disagree" into "better", e.g. A 0/6/4 vs B 5/5/0
        // -> B 5/4/1: the extra B error makes the errors-left-out reading
        // significant too. Both readings are then significant, so the rule
        // holds; noted as informational in the review, not a finding.)
        if (b[1] > 0 && compareWithErrors(A, arm(b[0], b[1] - 1, b[2] + 1), { batchPairs: R }).verdict === 'better') {
          assert.equal(compareArms({ passA: A.passes, nA: A.runs, passB: B.passes, nB: B.runs }).verdict, 'better', JSON.stringify({ a, b }));
        }
      }
    }
  }
  assert.ok(checked > 40_000, `checked ${checked}`);
});

test('[r3-err-2] the badge token change must not come only from runs that survived: B errors that burned 500k tokens each are left out of "median tokens"', () => {
  // A: 1/20 pass, 10k tokens every run. B: 10 runs pass with 1k tokens, 10 runs
  // end with is_error ("Prompt is too long") after using 500k tokens.
  const d = project({ 'a.txt': 'x' });
  const agent = fakeAgentBin(
    d,
    `const B = fs.existsSync(path.join(cwd, '.claude/skills/careful-coder/SKILL.md'));
const f = path.join(process.env.CTR_DIR, B ? 'b' : 'a');
fs.appendFileSync(f, 'x');
const k = fs.readFileSync(f, 'utf8').length;
const usage = (t) => ({ input_tokens: t, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
if (!B) emit(k === 1 ? 'ok' : 'nope', { usage: usage(10000) });
else if (k % 2) emit('ok', { usage: usage(1000) });
else emit('Prompt is too long', { is_error: true, usage: usage(500000) });`,
  );
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '20', '--seed', '3', '--out', 'out'], { CTR_DIR: d, HOME: path.join(d, 'home') }, { timeout: 120_000 });
  assert.equal(r.status, 0, r.stderr);
  const res = results(d);
  const s = res.summary;
  assert.equal(s.B.errors, 10);
  assert.equal(s.comparison.verdict, 'better', s.comparison.message);
  // Median over every B run that reported tokens: (1k x10, 500k x10) -> 250,500. A: 10,000.
  const allB = res.runs.filter((x) => x.arm === 'B' && x.tokens).map((x) => x.tokens.total).sort((x, y) => x - y);
  assert.equal(allB.length, 20);
  const m = (allB[9] + allB[10]) / 2;
  assert.ok(m > 10000, `median over all B runs is ${m}`);
  const b = badge(res);
  assert.doesNotMatch(b.message, /-\d+% tokens/, `badge claims fewer tokens with the skill, but over all runs that reported tokens B's median is ${m} vs A's 10,000: "${b.message}"`);
});

// ---------------- contamination ----------------

test('[r3-contam-1] fixture .claude/commands/careful-coder.md (a command is a skill Claude can invoke on its own) holding the skill must be caught', () => {
  const cmd = '---\ndescription: Read the tests first.\n---\nRead the tests before changing code.\n';
  const d = project({ 'a.txt': 'x', '.claude/commands/careful-coder.md': cmd });
  const agent = fakeAgentBin(d, LOG_AGENT);
  const log = path.join(d, 'log.txt');
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '1', '--out', 'out'], { REVIEW_LOG: log, HOME: path.join(d, 'home') });
  assertRefusedOrWarned(r, log, 'fx/.claude/commands/careful-coder.md is the same skill as a legacy command; arm A has it');
});

test('[r3-contam-2] user-level ~/.claude/commands/careful-coder.md with the skill body should be warned about', () => {
  const d = project({ 'a.txt': 'x' });
  write(path.join(d, 'home'), { '.claude/commands/careful-coder.md': '---\ndescription: Read the tests first.\n---\nRead the tests before changing code.\n' });
  const agent = fakeAgentBin(d, LOG_AGENT);
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '1', '--out', 'out'], { HOME: path.join(d, 'home') });
  assert.match(r.stderr, /careful-coder\.md/, `no warning for a user-level command copy of the skill.\nstderr:\n${r.stderr}`);
});

test('[r3-contam-3] fixture SKILL.md with the same body under another name and description must be caught', () => {
  const other = '---\nname: tdd\ndescription: Use when fixing bugs in JavaScript projects that have a test suite.\n---\nRead the tests before changing code.\n';
  const d = project({ 'a.txt': 'x', '.claude/skills/tdd/SKILL.md': other });
  const agent = fakeAgentBin(d, LOG_AGENT);
  const log = path.join(d, 'log.txt');
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '1', '--out', 'out'], { REVIEW_LOG: log, HOME: path.join(d, 'home') });
  assertRefusedOrWarned(r, log, 'fx/.claude/skills/tdd has the same body as the skill under test');
});

test('[r3-contam-4] rules loaded through a symlinked folder (.claude/rules/team -> ../team-rules) must be caught', () => {
  const d = project({ 'a.txt': 'x', 'team-rules/careful.md': INSTR }, { 'instr/CLAUDE.md': INSTR });
  fs.mkdirSync(path.join(d, 'fx/.claude/rules'), { recursive: true });
  fs.symlinkSync('../../team-rules', path.join(d, 'fx/.claude/rules/team'));
  const agent = fakeAgentBin(d, LOG_AGENT);
  const log = path.join(d, 'log.txt');
  const r = cli(d, ['run', '--skill', 'instr/CLAUDE.md', '--agent-bin', agent, '--n', '1', '--out', 'out'], { REVIEW_LOG: log, HOME: path.join(d, 'home') });
  assertRefusedOrWarned(r, log, '.claude/rules/team/careful.md (via a folder symlink inside the fixture) has the instructions');
});

test('[r3-contam-5] codex + instructions: a fixture AGENTS.override.md makes Codex ignore the AGENTS.md arm B writes; must be handled or warned', () => {
  // Codex: "In each directory, Codex checks AGENTS.override.md before AGENTS.md
  // ... includes at most one file per directory."
  // https://learn.chatgpt.com/docs/agent-configuration/agents-md.md
  const d = project({ 'a.txt': 'x', 'AGENTS.override.md': '# Local overrides\n\nUse 2-space indents.\n' }, { 'instr/AGENTS.md': INSTR });
  const log = path.join(d, 'log.txt');
  const agent = fakeAgentBin(
    d,
    `const f = ['AGENTS.override.md', 'AGENTS.md'].find((n) => fs.existsSync(path.join(cwd, n)));
const loaded = f ? fs.readFileSync(path.join(cwd, f), 'utf8') : '';
log((loaded.includes('Never edit test files') ? 'has' : 'lacks') + ' ' + (fs.existsSync(path.join(cwd, 'AGENTS.md')) ? 'B' : 'A'));
const ev = [{ type: 'thread.started', thread_id: 'x' }, { type: 'turn.started' }, { type: 'item.completed', item: { id: 'i', type: 'agent_message', text: 'ok' } }, { type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } }];
process.stdout.write(ev.map((e) => JSON.stringify(e)).join('\\n') + '\\n');`,
  );
  const r = cli(d, ['run', '--agent', 'codex', '--skill', 'instr/AGENTS.md', '--agent-bin', agent, '--n', '1', '--out', 'out'], { REVIEW_LOG: log, HOME: path.join(d, 'home') });
  const bLines = readLog(log).filter((l) => l.endsWith(' B'));
  const warned = /AGENTS\.override/.test(r.stderr);
  assert.ok(warned || (bLines.length > 0 && bLines.every((l) => l.startsWith('has'))), `arm B's Codex never sees the instructions (it reads AGENTS.override.md instead) and nothing says so.\nlog: ${readLog(log).join(', ')}\nstderr:\n${r.stderr}`);
});

test('[r3-contam-6] instructions kind: the agent\'s own edits to CLAUDE.md are wiped in arm B only, so identical behaviour scores differently', () => {
  // The agent does the same thing in both arms: append "DONE" to CLAUDE.md.
  const d = project({ 'a.txt': 'x', 'CLAUDE.md': '# Project\n' }, { 'instr/CLAUDE.md': INSTR }, TASK('      - type: regex\n        target: file:CLAUDE.md\n        pattern: DONE\n'));
  const agent = fakeAgentBin(d, `fs.appendFileSync(path.join(cwd, 'CLAUDE.md'), '\\nDONE\\n'); emit('ok');`);
  const r = cli(d, ['run', '--skill', 'instr/CLAUDE.md', '--agent-bin', agent, '--n', '3', '--out', 'out'], { HOME: path.join(d, 'home') });
  assert.equal(r.status, 0, r.stderr);
  const s = results(d).summary;
  assert.equal(s.A.passes, s.B.passes, `same agent behaviour, A ${s.A.passes}/${s.A.runs} vs B ${s.B.passes}/${s.B.runs}`);
});

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.email=r@x', '-c', 'user.name=r', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

test('[r3-contam-7] a fixture that is a git worktree: git in a "throwaway copy" writes to the real repo, and arm A can see arm B\'s commit with the skill in it', () => {
  const d = tmp('skill-ab-r3-git-');
  const repo = path.join(d, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  write(repo, { 'a.txt': 'x\n' });
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'worktree', 'add', '-q', '-b', 'feature', path.join(d, 'fx'));
  const before = git(repo, 'rev-parse', 'feature');
  write(d, { 'my-skill/SKILL.md': SKILL_MD, 'skill-ab.yml': TASK() });
  fs.mkdirSync(path.join(d, 'home'));
  // Every run commits everything it has (a common "commit your work" step) and
  // logs which files the branch history contains.
  const agent = fakeAgentBin(
    d,
    `import { execSync } from 'node:child_process';
const B = fs.existsSync(path.join(cwd, '.claude/skills/careful-coder'));
let seen = '';
try {
  seen = execSync('git log --name-only --format=', { cwd, encoding: 'utf8' });
  execSync('git add -A && git -c user.email=a@x -c user.name=a commit -q -m run --allow-empty', { cwd, stdio: 'ignore' });
} catch (e) { seen = 'git failed: ' + e.message; }
log((B ? 'B ' : 'A ') + (seen.includes('careful-coder') ? 'sees-skill' : 'clean'));
emit('ok');`,
  );
  const log = path.join(d, 'log.txt');
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '2', '--seed', '1', '--out', 'out'], { REVIEW_LOG: log, HOME: path.join(d, 'home') });
  const after = git(repo, 'rev-parse', 'feature');
  const lines = readLog(log);
  const problems = [];
  if (after !== before) problems.push(`the real repo's "feature" branch moved from ${before.slice(0, 7)} to ${after.slice(0, 7)} (${git(repo, 'rev-list', '--count', `${before}..${after}`)} commits from runs), but skill-ab exited ${r.status} with fixture_changed=${JSON.stringify(results(d).fixture_changed)}`);
  if (lines.some((l) => l === 'A sees-skill')) problems.push(`an arm A run saw arm B's commit containing .claude/skills/careful-coder (log: ${lines.join(', ')})`);
  assert.deepEqual(problems, []);
});

// ---------------- schedule: drift with several tasks and high concurrency ----------------

test('[r3-sched-1] 3 tasks x 10, --concurrency 8: drift that ignores the skill (only the first 40% of launches pass) gives no coloured verdict (control)', () => {
  const d = tmp('skill-ab-r3-');
  const tasks = ['t1', 't2', 't3'].map((id) => `  - id: ${id}\n    prompt: do it\n    fixture: fx\n    graders:\n      - type: regex\n        pattern: ok\n`).join('');
  write(d, { 'fx/a.txt': 'x', 'my-skill/SKILL.md': SKILL_MD, 'skill-ab.yml': `tasks:\n${tasks}` });
  fs.mkdirSync(path.join(d, 'home'));
  const agent = fakeAgentBin(
    d,
    `const f = path.join(process.env.CTR_DIR, 'launches');
fs.appendFileSync(f, 'x');
const k = fs.readFileSync(f, 'utf8').length;
setTimeout(() => emit(k <= 24 ? 'ok' : 'nope'), 30);`,
  );
  for (const seed of [1, 2, 3, 4]) {
    fs.rmSync(path.join(d, 'launches'), { force: true });
    const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '10', '--concurrency', '8', '--seed', String(seed), '--out', `out${seed}`], { CTR_DIR: d, HOME: path.join(d, 'home') }, { timeout: 120_000 });
    assert.equal(r.status, 0, r.stderr);
    const res = results(d, `out${seed}`);
    const s = res.summary;
    assert.ok(s.batchPairs >= 10, `seed ${seed}: ${s.batchPairs} pairs`);
    assert.equal(res.concurrency.used, 3);
    assert.ok(!['better', 'worse'].includes(s.comparison.verdict), `seed ${seed}: A ${s.A.passes}/${s.A.runs} vs B ${s.B.passes}/${s.B.runs} -> ${s.comparison.verdict}`);
  }
});
