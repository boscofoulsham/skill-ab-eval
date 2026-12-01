// Review: arm A must be skill-free, arm B must be A + the skill, and nothing
// may leak between arms or between runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmp, write, fakeAgentBin, cli, readLog, results, SKILL_MD } from './helpers.js';

// Agent that reports, per run, which SKILL.md / instruction files it can see
// in its working copy.
const SEES = `
const found = [];
const walk = (d, rel = '') => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const r = rel ? rel + '/' + e.name : e.name; if (e.isDirectory()) walk(path.join(d, e.name), r); else if (/SKILL\\.md$|^CLAUDE\\.md$|^AGENTS\\.md$/.test(e.name)) found.push(r + ':' + fs.readFileSync(path.join(d, e.name), 'utf8').includes('careful-coder')); } };
walk(cwd);
log(JSON.stringify({ hasInstalled: fs.existsSync('.claude/skills/careful-coder'), found }));
emit('ok');
`;

function project(fixtureFiles, skillFiles = { 'my-skill/SKILL.md': SKILL_MD }) {
  const d = tmp();
  write(d, { ...Object.fromEntries(Object.entries(fixtureFiles).map(([k, v]) => [`fx/${k}`, v])), ...skillFiles });
  write(d, {
    'skill-ab.yml': 'tasks:\n  - id: t\n    prompt: do it\n    fixture: fx\n    graders:\n      - type: regex\n        pattern: ok\n',
  });
  return d;
}

test('[contam-1] fixture already ships the same skill under a different folder name: arm A is not skill-free, so the run must refuse or warn', () => {
  // Realistic: the user tests a skill from the repo that ships it, so the
  // fixture contains .claude/skills/careful/SKILL.md (name: careful-coder).
  const d = project({ 'a.txt': 'x', '.claude/skills/careful/SKILL.md': SKILL_MD });
  const agent = fakeAgentBin(d, SEES);
  const log = path.join(d, 'log.txt');
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '2', '--out', 'out'], { REVIEW_LOG: log });
  const lines = readLog(log).map((l) => JSON.parse(l));
  // Builder fix (H2): skill-ab now refuses before any agent run, so the
  // original precondition (arm A ran and saw the skill) can no longer happen.
  // Accept either: refused up front with no runs, or (old behaviour) ran and warned.
  if (lines.length === 0) {
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /already contains the skill under test/);
    assert.match(r.stderr, /careful\/SKILL\.md is a skill named "careful-coder"/);
    return;
  }
  const armASawSkill = lines.some((l) => !l.hasInstalled && l.found.some((f) => f.endsWith(':true')));
  assert.ok(armASawSkill, 'precondition: arm A agent saw the skill in its copy');
  // What we want: skill-ab notices the skill is already in the fixture.
  assert.ok(r.status !== 0 || /already|arm A|skill-free|contain/i.test(r.stderr + r.stdout), `no refusal or warning; arm A silently had the skill.\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
});

test('[contam-2] fixture already has .claude/skills/<same name>: should refuse BEFORE spending agent runs, not run arm A n times then error every arm B', () => {
  const d = project({ 'a.txt': 'x', '.claude/skills/careful-coder/SKILL.md': SKILL_MD });
  const agent = fakeAgentBin(d, SEES);
  const log = path.join(d, 'log.txt');
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '3', '--out', 'out'], { REVIEW_LOG: log });
  assert.notEqual(r.status, 0, 'run must not report success');
  assert.equal(readLog(log).length, 0, `agent was launched ${readLog(log).length} time(s) (all arm A, with the skill present) before the problem was reported`);
});

test('[contam-3] fixture CLAUDE.md already contains the instructions under test: arm A has them too, must warn/refuse', () => {
  const body = '# careful-coder\nRead the tests before changing code.\n';
  const d = project({ 'a.txt': 'x', 'CLAUDE.md': body }, { 'instr/CLAUDE.md': body });
  const agent = fakeAgentBin(d, SEES);
  const r = cli(d, ['run', '--skill', 'instr/CLAUDE.md', '--agent-bin', agent, '--n', '2', '--out', 'out']);
  assert.ok(r.status !== 0 || /already|arm A|skill-free|contain/i.test(r.stderr + r.stdout), `no warning that arm A already has the instructions.\n${r.stdout}\n${r.stderr}`);
});

test('[contam-4] user-level skill installed under a different folder name (same frontmatter name) is not detected', () => {
  const d = project({ 'a.txt': 'x' });
  const home = tmp('skill-ab-review-home-');
  write(home, { '.claude/skills/careful/SKILL.md': SKILL_MD });
  const agent = fakeAgentBin(d, 'emit("ok")');
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '1', '--out', 'out'], { HOME: home });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /installed for your user/, 'no warning: ~/.claude/skills/careful has name: careful-coder and loads in arm A');
});

test('[contam-5] user-level skill with the same folder name IS warned about (control)', () => {
  const d = project({ 'a.txt': 'x' });
  const home = tmp('skill-ab-review-home-');
  write(home, { '.claude/skills/careful-coder/SKILL.md': SKILL_MD });
  const agent = fakeAgentBin(d, 'emit("ok")');
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '1', '--out', 'out'], { HOME: home });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /careful-coder is installed for your user/);
  // and the user's skill folder is untouched
  assert.equal(fs.readFileSync(path.join(home, '.claude/skills/careful-coder/SKILL.md'), 'utf8'), SKILL_MD);
});

test('[contam-6] no leftovers between runs: every run starts from a pristine copy, arm A never sees arm B files (sequential)', () => {
  const d = project({ 'a.txt': 'x' });
  const agent = fakeAgentBin(
    d,
    `const leftovers = fs.readdirSync(cwd).filter((n) => n.startsWith('marker-'));
fs.writeFileSync('marker-' + process.pid, 'x');
fs.writeFileSync('a.txt', 'changed by ' + process.pid);
log(JSON.stringify({ leftovers, installed: fs.existsSync('.claude/skills/careful-coder') }));
emit('ok');`,
  );
  const log = path.join(d, 'log.txt');
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '4', '--out', 'out'], { REVIEW_LOG: log });
  assert.equal(r.status, 0, r.stderr);
  const lines = readLog(log).map((l) => JSON.parse(l));
  assert.equal(lines.length, 8);
  assert.ok(lines.every((l) => l.leftovers.length === 0), 'a run saw files left by an earlier run');
  assert.equal(lines.filter((l) => l.installed).length, 4, 'exactly the 4 arm B runs have the skill');
  const res = results(d);
  for (const run of res.runs) assert.equal(!!run.installed, run.arm === 'B');
  assert.equal(fs.readFileSync(path.join(d, 'fx', 'a.txt'), 'utf8'), 'x');
});

test('[contam-7] with --concurrency, an arm A agent can read the live arm B copy (with the skill) next to it in the shared temp root', () => {
  const d = project({ 'a.txt': 'x' });
  // Arm B runs sleep so they are alive while arm A looks around. Arm A looks
  // up 3 levels (work -> A-n -> task -> tempRoot) for an installed skill.
  const agent = fakeAgentBin(
    d,
    `const installed = fs.existsSync('.claude/skills/careful-coder');
let leaked = [];
if (!installed) {
  const start = Date.now();
  while (Date.now() - start < 1500 && leaked.length === 0) {
    // Builder change: every run now has its own temp folder directly under
    // the system temp dir, so search that whole temp dir (walking up from
    // cwd to / would scan the entire filesystem).
    const root = fs.realpathSync(process.env.TMPDIR || '/tmp');
    const walk = (p, depth) => { if (depth > 7) return; let es = []; try { es = fs.readdirSync(p, { withFileTypes: true }); } catch { return; } for (const e of es) { const q = path.join(p, e.name); if (e.isDirectory()) walk(q, depth + 1); else if (e.name === 'SKILL.md' && q.includes('careful-coder') && /[\\/]skill-ab-[^\\/]+[\\/]work[\\/]/.test(q)) leaked.push(q); } };
    walk(root, 0);
  }
} else { const t = Date.now(); while (Date.now() - t < 1500) {} }
log(JSON.stringify({ installed, leaked: leaked.length }));
emit('ok');`,
  );
  const log = path.join(d, 'log.txt');
  // Own temp dir, so copies made by other test files running in parallel
  // can't show up as false leaks.
  const t = tmp('skill-ab-review-tmpdir-');
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '3', '--concurrency', '4', '--out', 'out'], { REVIEW_LOG: log, TMPDIR: t });
  assert.equal(r.status, 0, r.stderr);
  const lines = readLog(log).map((l) => JSON.parse(l));
  const aLeaks = lines.filter((l) => !l.installed && l.leaked > 0).length;
  assert.equal(aLeaks, 0, `${aLeaks} arm A run(s) could read arm B's installed SKILL.md via the shared temp root`);
});

test('[contam-8] graders see the installed skill: a "working tree has no stray files" grader passes in A and fails in B for reasons unrelated to the agent', () => {
  const d = project({ 'a.txt': 'x' });
  write(d, {
    'skill-ab.yml':
      'tasks:\n  - id: t\n    prompt: do it\n    fixture: fx\n    graders:\n      - type: command\n        run: test "$(find . -type f | wc -l)" -eq 1\n',
  });
  const agent = fakeAgentBin(d, 'emit("ok")');
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '3', '--out', 'out']);
  const res = results(d);
  const passA = res.summary.A.passes;
  const passB = res.summary.B.passes;
  assert.equal(passA, 3, r.stderr);
  assert.equal(passB, passA, `identical agent behaviour, but B scored ${passB}/3 vs A ${passA}/3 because graders see .claude/skills`);
});
