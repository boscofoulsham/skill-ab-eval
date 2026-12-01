// Round-2 independent review: new variants of the round-1 high/medium fixes.
//   contamination  - instructions/skill text in places the preflight doesn't scan,
//                    near-duplicate skills, user-level copies
//   errors         - errors vs fails in the verdict, end to end and exhaustively
//   signals        - SIGTERM / SIGHUP cleanup, judge dirs, busy writers
//   schedule       - single-arm batches: structure and time-order confounding
//   stats          - three results.json files recomputed by hand (SciPy + exact fractions)
// Tests that fail document findings in ../../../skill-ab.review2.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmp, write, fakeAgentBin, cli, cliAsync, readLog, results, SKILL_MD } from './helpers.js';
import { summarize, buildSchedule } from '../../src/runner.js';
import { badge } from '../../src/report.js';
import { isSignificant } from '../../src/stats.js';

const TASK = (graders = '      - type: regex\n        pattern: ok\n') => `tasks:\n  - id: t\n    prompt: do it\n    fixture: fx\n    graders:\n${graders}`;
const INSTR = '# careful-coder\n\nRead the tests before changing code.\nNever edit test files.\n';
const SKILL_BODY = 'Read the tests before changing code.';

function project(fixtureFiles, extra = { 'my-skill/SKILL.md': SKILL_MD }) {
  const d = tmp('skill-ab-r2-');
  write(d, { ...Object.fromEntries(Object.entries(fixtureFiles).map(([k, v]) => [`fx/${k}`, v])), ...extra, 'skill-ab.yml': TASK() });
  return d;
}

// Refused before any agent run, or at least a warning that arm A has it.
function assertRefusedOrWarned(r, logFile, what) {
  const launched = readLog(logFile).length;
  const refused = r.status !== 0 && launched === 0;
  const warned = /already contains|installed for your user|arm A would not|skill-free/i.test(r.stderr);
  assert.ok(refused || warned, `${what}: no refusal and no warning; ${launched} agent run(s) launched, exit ${r.status}.\nstderr:\n${r.stderr}`);
}

const LOG_AGENT = 'log("run"); emit("ok");';

// ---------------- contamination ----------------

test('[r2-contam-1] instructions under test already in the fixture\'s .claude/rules/*.md (Claude Code loads these at launch) must be caught', () => {
  const d = project({ 'a.txt': 'x', '.claude/rules/careful.md': INSTR }, { 'instr/CLAUDE.md': INSTR });
  const agent = fakeAgentBin(d, LOG_AGENT);
  const log = path.join(d, 'log.txt');
  const r = cli(d, ['run', '--skill', 'instr/CLAUDE.md', '--agent-bin', agent, '--n', '1', '--out', 'out'], { REVIEW_LOG: log });
  assertRefusedOrWarned(r, log, '.claude/rules/careful.md has the instructions; arm A loads it');
});

test('[r2-contam-2] fixture CLAUDE.md that @imports a file holding the instructions under test must be caught', () => {
  const d = project({ 'a.txt': 'x', 'CLAUDE.md': '# Project\n\n@docs/careful.md\n', 'docs/careful.md': INSTR }, { 'instr/CLAUDE.md': INSTR });
  const agent = fakeAgentBin(d, LOG_AGENT);
  const log = path.join(d, 'log.txt');
  const r = cli(d, ['run', '--skill', 'instr/CLAUDE.md', '--agent-bin', agent, '--n', '1', '--out', 'out'], { REVIEW_LOG: log });
  assertRefusedOrWarned(r, log, 'CLAUDE.md imports docs/careful.md (the instructions); arm A loads it');
});

test('[r2-contam-3] instructions in a nested sub/dir/CLAUDE.md are caught before any run (control)', () => {
  const d = project({ 'a.txt': 'x', 'pkg/sub/CLAUDE.md': `# sub\n\n${INSTR}` }, { 'instr/CLAUDE.md': INSTR });
  const agent = fakeAgentBin(d, LOG_AGENT);
  const log = path.join(d, 'log.txt');
  const r = cli(d, ['run', '--skill', 'instr/CLAUDE.md', '--agent-bin', agent, '--n', '1', '--out', 'out'], { REVIEW_LOG: log });
  assert.notEqual(r.status, 0);
  assert.equal(readLog(log).length, 0);
  assert.match(r.stderr, /pkg\/sub\/CLAUDE\.md already contains the instructions under test/);
});

test('[r2-contam-4] instructions with CRLF endings and re-wrapped whitespace in the fixture CLAUDE.md are still caught (control)', () => {
  const crlf = INSTR.replace(/\n/g, '\r\n').replace('Never edit', 'Never   edit');
  const d = project({ 'a.txt': 'x', 'CLAUDE.md': `﻿# Project\r\n\r\n${crlf}` }, { 'instr/CLAUDE.md': INSTR });
  const agent = fakeAgentBin(d, LOG_AGENT);
  const log = path.join(d, 'log.txt');
  const r = cli(d, ['run', '--skill', 'instr/CLAUDE.md', '--agent-bin', agent, '--n', '1', '--out', 'out'], { REVIEW_LOG: log });
  assert.notEqual(r.status, 0);
  assert.equal(readLog(log).length, 0);
});

test('[r2-contam-5] instructions in .cursor/rules are NOT refused (documents behaviour: neither Claude Code nor Codex auto-loads Cursor rules)', () => {
  const d = project({ 'a.txt': 'x', '.cursor/rules/careful.mdc': `---\nalwaysApply: true\n---\n${INSTR}`, '.cursorrules': INSTR }, { 'instr/CLAUDE.md': INSTR });
  const agent = fakeAgentBin(d, LOG_AGENT);
  const log = path.join(d, 'log.txt');
  const r = cli(d, ['run', '--skill', 'instr/CLAUDE.md', '--agent-bin', agent, '--n', '1', '--out', 'out'], { REVIEW_LOG: log });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readLog(log).length, 2);
});

test('[r2-contam-6] skill under test whose SKILL.md body is pasted into the fixture CLAUDE.md: arm A has the skill text always-on, must be caught', () => {
  const d = project({ 'a.txt': 'x', 'CLAUDE.md': `# Project rules\n\n${SKILL_BODY}\n` });
  const agent = fakeAgentBin(d, LOG_AGENT);
  const log = path.join(d, 'log.txt');
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '1', '--out', 'out'], { REVIEW_LOG: log });
  assertRefusedOrWarned(r, log, 'fixture CLAUDE.md holds the SKILL.md body');
});

test('[r2-contam-7] fixture ships an older, slightly edited copy of the skill under another name: must be caught (near-duplicate)', () => {
  const old = '---\nname: careful-coder-v1\ndescription: Read the tests first.\n---\nRead the tests before changing any code.\n';
  const d = project({ 'a.txt': 'x', '.claude/skills/careful-coder-v1/SKILL.md': old });
  const agent = fakeAgentBin(d, LOG_AGENT);
  const log = path.join(d, 'log.txt');
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '1', '--out', 'out'], { REVIEW_LOG: log });
  assertRefusedOrWarned(r, log, 'fixture has careful-coder-v1 (one word different from the skill under test)');
});

test('[r2-contam-8] same skill name with BOM + CRLF + quoted name in a deep fixture path is refused (control)', () => {
  const md = '﻿---\r\nname: "careful-coder"\r\ndescription: x\r\n---\r\nsomething else entirely\r\n';
  const d = project({ 'a.txt': 'x', 'vendor/pkg/.claude/skills/zz/SKILL.md': md });
  const agent = fakeAgentBin(d, LOG_AGENT);
  const log = path.join(d, 'log.txt');
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '1', '--out', 'out'], { REVIEW_LOG: log });
  assert.notEqual(r.status, 0);
  assert.equal(readLog(log).length, 0);
  assert.match(r.stderr, /is a skill named "careful-coder"/);
});

test('[r2-contam-9] codex: fixture .agents/skills/<other folder>/SKILL.md byte-identical to the skill is refused (control)', () => {
  const d = project({ 'a.txt': 'x', '.agents/skills/same/SKILL.md': SKILL_MD });
  const agent = fakeAgentBin(d, LOG_AGENT);
  const log = path.join(d, 'log.txt');
  const r = cli(d, ['run', '--agent', 'codex', '--skill', 'my-skill', '--agent-bin', agent, '--n', '1', '--out', 'out'], { REVIEW_LOG: log });
  assert.notEqual(r.status, 0);
  assert.equal(readLog(log).length, 0);
});

test('[r2-contam-10] user-level ~/.claude/skills entry that is a symlink to a copy of the skill is warned about (control)', () => {
  const d = project({ 'a.txt': 'x' });
  const home = tmp('skill-ab-r2-home-');
  write(home, { 'elsewhere/cc/SKILL.md': SKILL_MD });
  fs.mkdirSync(path.join(home, '.claude', 'skills'), { recursive: true });
  fs.symlinkSync(path.join(home, 'elsewhere', 'cc'), path.join(home, '.claude', 'skills', 'linked'));
  const agent = fakeAgentBin(d, 'emit("ok")');
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '1', '--out', 'out'], { HOME: home });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /linked is installed for your user/);
});

test('[r2-contam-11] user-level ~/.claude/skills copy that is slightly edited and renamed is warned about', () => {
  const d = project({ 'a.txt': 'x' });
  const home = tmp('skill-ab-r2-home-');
  write(home, { '.claude/skills/careful-old/SKILL.md': '---\nname: careful-old\ndescription: Read the tests first.\n---\nRead the tests before changing any code.\n' });
  const agent = fakeAgentBin(d, 'emit("ok")');
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '1', '--out', 'out'], { HOME: home });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /installed for your user/, 'no warning for a near-identical user-level skill that loads in arm A');
});

test('[r2-contam-12] instructions under test in user-level ~/.claude/rules/*.md (loaded in every project) are warned about', () => {
  const d = project({ 'a.txt': 'x' }, { 'instr/CLAUDE.md': INSTR });
  const home = tmp('skill-ab-r2-home-');
  write(home, { '.claude/rules/careful.md': INSTR });
  const agent = fakeAgentBin(d, 'emit("ok")');
  const r = cli(d, ['run', '--skill', 'instr/CLAUDE.md', '--agent-bin', agent, '--n', '1', '--out', 'out'], { HOME: home });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /installed for your user|may load in arm A/, 'no warning for ~/.claude/rules/careful.md');
});

// ---------------- errors vs fails ----------------

// Agent whose behaviour depends on its arm and on how many runs of that arm
// have happened so far (sequential runs, so the count is exact).
const ARM_COUNTER = (aBody, bBody) => `
const withSkill = fs.existsSync('.claude/skills/careful-coder');
const f = path.join(process.env.COUNTS, withSkill ? 'B' : 'A');
fs.appendFileSync(f, 'x');
const i = fs.readFileSync(f, 'utf8').length; // 1-based run number in this arm
if (withSkill) { ${bBody} } else { ${aBody} }
`;

test('[r2-err-1] end to end: B errors on half its runs (is_error), A fails on half: verdict must not be "better", badge grey and says errored', () => {
  const d = project({ 'a.txt': 'x' });
  const counts = tmp('skill-ab-r2-counts-');
  const agent = fakeAgentBin(d, ARM_COUNTER("emit(i % 2 ? 'no' : 'ok');", "if (i % 2) emit('API Error: 529 overloaded', { is_error: true }); else emit('ok');"));
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '20', '--out', 'out'], { COUNTS: counts }, { timeout: 120_000 });
  assert.equal(r.status, 0, r.stderr);
  const res = results(d);
  assert.deepEqual([res.summary.A.passes, res.summary.A.errors, res.summary.B.passes, res.summary.B.errors], [10, 0, 10, 10]);
  assert.equal(res.summary.comparison.verdict, 'errors-disagree', res.summary.comparison.message);
  assert.equal(res.badge.color, 'lightgrey');
  assert.match(res.badge.message, /10 errored/);
  assert.match(res.badge.message, /inconclusive: errors/);
});

test('[r2-err-2] end to end: errors only in arm A (A 10 ok + 10 errors, B 10 ok + 10 fails): must not be "worse"/red', () => {
  const d = project({ 'a.txt': 'x' });
  const counts = tmp('skill-ab-r2-counts-');
  const agent = fakeAgentBin(d, ARM_COUNTER("if (i % 2) emit('boom', { is_error: true }); else emit('ok');", "emit(i % 2 ? 'no' : 'ok');"));
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '20', '--out', 'out'], { COUNTS: counts }, { timeout: 120_000 });
  assert.equal(r.status, 0, r.stderr);
  const res = results(d);
  assert.notEqual(res.summary.comparison.verdict, 'worse');
  assert.equal(res.badge.color, 'lightgrey');
});

test('[r2-err-3] end to end: a judge that never answers PASS/FAIL in arm B only is an error, not a pass or a fail', () => {
  const d = project({ 'a.txt': 'x' });
  write(d, { 'skill-ab.yml': TASK('      - type: llm_judge\n        rubric: says ok\n') });
  // Judge calls get --tools ''; agent runs write a marker so the judge knows the arm.
  const agent = fakeAgentBin(d, `
if (argv.includes('--tools')) { emit(prompt.includes('WITH-SKILL') ? 'I cannot decide' : 'PASS looks fine'); }
else emit(fs.existsSync('.claude/skills/careful-coder') ? 'WITH-SKILL ok' : 'ok');`);
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '3', '--out', 'out']);
  const res = results(d);
  assert.deepEqual([res.summary.A.passes, res.summary.A.errors, res.summary.B.passes, res.summary.B.errors], [3, 0, 0, 3], r.stderr);
  assert.equal(r.status, 2, 'no graded runs in arm B -> exit 2');
  assert.equal(res.summary.comparison.verdict, 'no-data');
});

test('[r2-err-4] exhaustive (0..5 pass/fail/error per arm): a coloured badge only when BOTH the errors-as-fails and the errors-left-out readings are significant in the same direction', () => {
  const mk = (arm, p, f, e) => [
    ...Array.from({ length: p }, () => ({ arm, task: 't', status: 'pass' })),
    ...Array.from({ length: f }, () => ({ arm, task: 't', status: 'fail' })),
    ...Array.from({ length: e }, () => ({ arm, task: 't', status: 'error' })),
  ];
  let checked = 0;
  for (let pa = 0; pa <= 5; pa++) for (let fa = 0; fa <= 5; fa++) for (let ea = 0; ea <= 5; ea++)
    for (let pb = 0; pb <= 5; pb++) for (let fb = 0; fb <= 5; fb++) for (let eb = 0; eb <= 5; eb++) {
      if (pa + fa + ea === 0 || pb + fb + eb === 0) continue;
      const runs = [...mk('A', pa, fa, ea), ...mk('B', pb, fb, eb)];
      const s = summarize(runs, ['t']);
      const c = s.comparison;
      const b = badge({ dry_run: false, summary: s, runs, warnings: [] });
      if (b.color === 'lightgrey') continue;
      checked++;
      const dir = b.color === 'brightgreen' ? 1 : -1;
      const ok = (cmp) => isSignificant(cmp.p) && Math.sign(cmp.diff.diff) === dir;
      assert.ok(ok(c) && ok(c.graded), `A ${pa}/${fa}/${ea} B ${pb}/${fb}/${eb} (pass/fail/error): ${b.color} badge but ${c.message}`);
    }
  assert.ok(checked > 0);
});

// ---------------- signals ----------------

async function startAndSignal({ sig, agentBody, args = [], yml = TASK(), waitFor = 1, extraEnv = {} }) {
  const d = tmp('skill-ab-r2-');
  const t = tmp('skill-ab-r2-tmpdir-');
  write(d, { 'fx/a.txt': 'x', 'my-skill/SKILL.md': SKILL_MD, 'skill-ab.yml': yml });
  const pids = path.join(d, 'pids.txt');
  const agent = fakeAgentBin(d, agentBody);
  const child = cliAsync(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '4', '--out', 'out', ...args], { TMPDIR: t, PIDS: pids, ...extraEnv });
  let stderr = '';
  child.stderr.on('data', (x) => (stderr += x));
  const deadline = Date.now() + 20_000;
  while (readLog(pids).length < waitFor && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  assert.ok(readLog(pids).length >= waitFor, `only ${readLog(pids).length} process(es) started; stderr: ${stderr}`);
  await new Promise((r) => setTimeout(r, 200));
  child.kill(sig);
  const code = await new Promise((r) => child.on('close', (c, s) => r(c ?? s)));
  await new Promise((r) => setTimeout(r, 500));
  const alive = readLog(pids).map(Number).filter((pid) => {
    try { process.kill(pid, 0); } catch { return false; }
    try { if (/^\d+ \(.*\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'))) return false; } catch { /* no procfs */ }
    return true;
  });
  for (const pid of alive) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  const left = fs.readdirSync(t).filter((n) => n.startsWith('skill-ab-'));
  return { code, alive, left, stderr, d };
}

const HANG = 'fs.appendFileSync(process.env.PIDS, process.pid + "\\n"); setInterval(() => {}, 1000);';

test('[r2-sig-1] SIGTERM with --concurrency 2: agents killed, every temp copy removed, exit 130', async () => {
  const { code, alive, left, stderr } = await startAndSignal({ sig: 'SIGTERM', agentBody: HANG, args: ['--concurrency', '2'], waitFor: 2 });
  assert.equal(code, 130, stderr);
  assert.deepEqual(alive, [], 'agent processes still running after SIGTERM');
  assert.deepEqual(left, [], `temp dirs left after SIGTERM: ${left}`);
  assert.match(stderr, /throwaway copies removed/);
});

test('[r2-sig-2] SIGTERM while an llm_judge is running: the judge is killed and its temp folder removed too', async () => {
  const body = `if (argv.includes('--tools')) { ${HANG} } else emit('ok');`;
  const { code, alive, left, stderr } = await startAndSignal({ sig: 'SIGTERM', agentBody: body, yml: TASK('      - type: llm_judge\n        rubric: says ok\n') });
  assert.equal(code, 130, stderr);
  assert.deepEqual(alive, []);
  assert.deepEqual(left, [], `left: ${left}`);
});

// Writers churn a bounded set of 2,000 file names so the test can't fill the disk.
test('[r2-sig-3] SIGTERM while the agent (and a grandchild) are creating files as fast as they can: no temp copies left', async () => {
  const body = `fs.appendFileSync(process.env.PIDS, process.pid + "\\n");
const { spawn } = await import('node:child_process');
const kid = spawn(process.execPath, ['-e', 'const fs=require("fs");let i=0;for(;;){try{fs.mkdirSync("k"+(i%50),{recursive:true});fs.writeFileSync("k"+(i%50)+"/f"+(i%2000),"x")}catch{}i++}'], { stdio: 'ignore' });
fs.appendFileSync(process.env.PIDS, kid.pid + "\\n");
let i = 0; const tick = () => { for (let j = 0; j < 200; j++) { try { fs.mkdirSync('d' + (i % 50), { recursive: true }); fs.writeFileSync('d' + (i % 50) + '/f' + (i % 2000), 'x'); } catch {} i++; } setImmediate(tick); }; tick();`;
  const { code, alive, left, stderr } = await startAndSignal({ sig: 'SIGTERM', agentBody: body, waitFor: 2 });
  assert.equal(code, 130, stderr);
  assert.deepEqual(alive, []);
  assert.deepEqual(left, [], `left: ${left}`);
});

test('[r2-sig-4] SIGHUP (terminal window closed / ssh dropped) also kills agents and removes temp copies', async () => {
  const { alive, left, stderr } = await startAndSignal({ sig: 'SIGHUP', agentBody: HANG });
  assert.deepEqual(alive, [], `agent still running after SIGHUP; stderr: ${stderr}`);
  assert.deepEqual(left, [], `temp copies left after SIGHUP: ${left}`);
});

test('[r2-sig-5] SIGTERM with --keep-workdirs keeps the copies and does not delete them', async () => {
  const { code, left, stderr } = await startAndSignal({ sig: 'SIGTERM', agentBody: HANG, args: ['--keep-workdirs'] });
  assert.equal(code, 130, stderr);
  assert.ok(left.length >= 1, 'kept copy was deleted');
  assert.match(stderr, /were kept/);
});

// ---------------- schedule ----------------

test('[r2-sched-1] schedule structure over 2,000 random configs: single-arm batches, A/B chunks matched task-for-task and adjacent, ~half the pairs start with A', () => {
  let pairs = 0;
  let aFirst = 0;
  for (let s = 0; s < 2000; s++) {
    const T = 1 + (s % 4);
    const n = 1 + (s % 7);
    const c = 1 + (s % 9);
    const tasks = Array.from({ length: T }, (_, i) => ({ id: `t${i}` }));
    const jobs = buildSchedule(tasks, n, s, c);
    assert.equal(jobs.length, 2 * T * n);
    const batches = [];
    for (const j of jobs) (batches[j.batch] ||= []).push(j);
    for (const b of batches) assert.equal(new Set(b.map((j) => j.arm)).size, 1, 'mixed-arm batch');
    for (let i = 0; i < batches.length; i += 2) {
      const [x, y] = [batches[i], batches[i + 1]];
      assert.ok(y && x[0].arm !== y[0].arm, 'batches must come in A/B pairs');
      const key = (b) => b.map((j) => `${j.task.id}#${j.rep}`).sort().join(',');
      assert.equal(key(x), key(y), 'paired batches must hold the same task/rep jobs');
      assert.ok(x.length <= c);
      pairs++;
      if (x[0].arm === 'A') aFirst++;
    }
  }
  const frac = aFirst / pairs;
  assert.ok(frac > 0.47 && frac < 0.53, `A first in ${(frac * 100).toFixed(1)}% of pairs`);
});

// Agent that ignores the skill entirely. It passes only in the first half of
// the experiment's agent launches: a stand-in for drift over time (rate limits
// kicking in, a model or API change, a cache going cold).
const DRIFT = `
fs.appendFileSync(process.env.LAUNCHES, 'x');
const k = fs.readFileSync(process.env.LAUNCHES, 'utf8').length;
await new Promise((r) => setTimeout(r, 50));
emit(k <= Number(process.env.HALF) ? 'ok' : 'no');`;

function driftRun(concurrency) {
  const d = project({ 'a.txt': 'x' });
  const launches = path.join(tmp('skill-ab-r2-launch-'), 'n');
  const agent = fakeAgentBin(d, DRIFT);
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '10', '--concurrency', String(concurrency), '--out', 'out'], { LAUNCHES: launches, HALF: '10' }, { timeout: 120_000 });
  assert.equal(r.status, 0, r.stderr);
  return results(d);
}

test('[r2-sched-2] control: with --concurrency 1, drift over time that ignores the skill does NOT produce a decisive verdict', () => {
  const res = driftRun(1);
  assert.ok(!['better', 'worse'].includes(res.summary.comparison.verdict), res.summary.comparison.message);
});

test('[r2-sched-3] with --concurrency >= runs per arm, the same drift lands on one arm only and must not produce a decisive (coloured) verdict', () => {
  const res = driftRun(10);
  const s = res.summary;
  assert.ok(!['better', 'worse'].includes(s.comparison.verdict), `skill has no effect, but A ${s.A.passes}/${s.A.runs} vs B ${s.B.passes}/${s.B.runs} -> ${s.comparison.verdict} (${res.badge.color} badge): the whole of each arm ran in one time block`);
});

// ---------------- stats recomputed by hand ----------------
// Each case: a dry run (deterministic fake agent seeded by --seed) whose
// results.json I recomputed independently from its `runs` array with
// scipy.stats.fisher_exact, statsmodels proportion_confint(method="wilson") /
// confint_proportions_2indep(method="newcomb"), and exact Fisher p with
// Python fractions. See skill-ab.review2.md for the tables.
// Values from /tmp/r2-recompute.py (SciPy 1.18.1, statsmodels 0.15.0, exact
// fractions for Fisher: 280310/9197571, 591770/3065857, 307066/486614359).
const HAND = [
  { id: 1, seed: 1, n: 8, passA: 12, nA: 24, passB: 20, nB: 24, aLow: 0.3142742581957335, aHigh: 0.6857257418042665, bLow: 0.6414692935030094, bHigh: 0.9332132367136706, dLow: 0.06630176038968838, dHigh: 0.5442125553254741, p: 0.030476524725930355, verdict: 'better' },
  { id: 2, seed: 2, n: 8, passA: 15, nA: 24, passB: 20, nB: 24, aLow: 0.42709962442674265, aHigh: 0.7884063244045123, bLow: 0.6414692935030094, bHigh: 0.9332132367136706, dLow: -0.043685389454091395, dHigh: 0.4300100207664097, p: 0.19301943958899584, verdict: 'no-clear-difference' },
  { id: 3, seed: 7, n: 10, passA: 14, nA: 30, passB: 27, nB: 30, aLow: 0.30232388907699753, aHigh: 0.638577003801267, bLow: 0.7437891742081592, bHigh: 0.9654001112526659, dLow: 0.2010512072273826, dHigh: 0.6102110399493694, p: 0.0006310253578028921, verdict: 'better' },
];

for (const h of HAND) {
  test(`[r2-stats-${h.id}] dry run seed ${h.seed} n ${h.n}: pass rates, Wilson CIs, Newcombe CI and Fisher p match an independent recomputation`, () => {
    const d = tmp('skill-ab-r2-');
    const init = cli(d, ['init']);
    assert.equal(init.status, 0, init.stderr);
    write(d, { 'my-skill/SKILL.md': SKILL_MD });
    const r = cli(d, ['run', '--skill', 'my-skill', '--dry-run', '--n', String(h.n), '--seed', String(h.seed), '--out', 'out'], {}, { timeout: 120_000 });
    assert.equal(r.status, 0, r.stderr);
    const res = results(d);
    const s = res.summary;
    const c = s.comparison;
    // counts straight from the run records
    const cnt = (arm, st) => res.runs.filter((x) => x.arm === arm && x.status === st).length;
    assert.deepEqual([cnt('A', 'pass'), res.runs.filter((x) => x.arm === 'A').length, cnt('B', 'pass'), res.runs.filter((x) => x.arm === 'B').length], [h.passA, h.nA, h.passB, h.nB]);
    assert.deepEqual([s.A.passes, s.A.runs, s.B.passes, s.B.runs], [h.passA, h.nA, h.passB, h.nB]);
    const close = (x, y, what) => assert.ok(Math.abs(x - y) < 1e-9, `${what}: tool ${x}, hand ${y}`);
    close(c.a.low, h.aLow, 'A Wilson low');
    close(c.a.high, h.aHigh, 'A Wilson high');
    close(c.b.low, h.bLow, 'B Wilson low');
    close(c.b.high, h.bHigh, 'B Wilson high');
    close(c.diff.low, h.dLow, 'Newcombe low');
    close(c.diff.high, h.dHigh, 'Newcombe high');
    close(c.p, h.p, 'Fisher p');
    assert.equal(c.verdict, h.verdict);
  });
}
