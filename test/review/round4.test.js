// Round-4 independent review (Gate 2). New attacks on the round-3 fixes:
//   git      - the mirror-clone path for worktree/submodule fixtures, and other
//              ways a run can reach the user's real repo
//   tokens   - what the badge's token figure can still claim
//   stats    - p-value display at the 0.05 boundary, larger arms
//   instr    - taking the instructions block back out of CLAUDE.md
//   naming   - the rename to skill-ab-eval in user-facing text
// Tests that fail document findings in ../../../skill-ab.review4.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmp, write, fakeAgentBin, cli, readLog, results, SKILL_MD } from './helpers.js';
import { fisherExact, isSignificant, formatP, compareArms } from '../../src/stats.js';
import { badge } from '../../src/report.js';
import { copyFixture } from '../../src/fixture.js';
import { installSkill, uninstallSkill, detectSkill, preflightContamination } from '../../src/skill.js';

const TASK = (graders = '      - type: regex\n        pattern: ok\n') => `tasks:\n  - id: t\n    prompt: do it\n    fixture: fx\n    graders:\n${graders}`;

// Git with an identity and no user/global config, so tests never depend on
// (or touch) the machine's git setup.
function gitEnv(home) {
  return { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'r', GIT_AUTHOR_EMAIL: 'r@x', GIT_COMMITTER_NAME: 'r', GIT_COMMITTER_EMAIL: 'r@x' };
}
function gitIn(home) {
  return (cwd, ...args) => {
    const r = spawnSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8', env: gitEnv(home) });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
}
function setup(prefix) {
  const d = tmp(prefix);
  const home = path.join(d, 'home');
  fs.mkdirSync(home);
  return { d, home, git: gitIn(home) };
}
function initRepo(git, dir, files = { 'a.txt': 'x\n' }) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  write(dir, files);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
}

// ---------------- git: can a run reach the user's real repo? ----------------

test('[r4-git-1] worktree fixture: an in-place write to an object file in the copy must not reach the real repo (mirror clone hard-links objects)', () => {
  const { d, home, git } = setup('skill-ab-r4-git-');
  const repo = path.join(d, 'repo');
  initRepo(git, repo, { 'a.txt': 'x\n', 'b.txt': 'y\n' });
  git(repo, 'worktree', 'add', '-q', '-b', 'feature', path.join(d, 'fx'));
  write(d, { 'my-skill/SKILL.md': SKILL_MD, 'skill-ab.yml': TASK() });
  // The agent rewrites one object file in place (as root, or after chmod u+w,
  // as any owner can). In a plain copy this only damages the throwaway copy.
  const agent = fakeAgentBin(
    d,
    `const objDir = path.join(cwd, '.git', 'objects');
let target = null;
for (const sub of fs.readdirSync(objDir)) {
  if (!/^[0-9a-f]{2}$/.test(sub)) continue;
  const f = fs.readdirSync(path.join(objDir, sub))[0];
  if (f) { target = path.join(objDir, sub, f); break; }
}
if (target) { fs.chmodSync(target, 0o644); fs.writeFileSync(target, 'garbage'); }
emit('ok');`,
  );
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '1', '--seed', '1', '--out', 'out'], { HOME: home });
  assert.equal(r.status, 0, r.stderr);
  const fsck = spawnSync('git', ['fsck', '--full'], { cwd: repo, encoding: 'utf8', env: gitEnv(home) });
  assert.equal(fsck.status, 0, `the user's real repo is corrupt after a run wrote into its own throwaway copy (fixture_changed=${JSON.stringify(results(d).fixture_changed)}, exit ${r.status}):\n${fsck.stderr.trim().split('\n').slice(0, 3).join('\n')}`);
});

test('[r4-git-2] plain repo fixture with a linked worktree elsewhere: `git worktree repair` in the copy must not rewrite the user\'s real worktree', () => {
  const { d, home, git } = setup('skill-ab-r4-git-');
  const fx = path.join(d, 'fx');
  initRepo(git, fx);
  const wt = path.join(d, 'feature-wt');
  git(fx, 'worktree', 'add', '-q', '-b', 'feature', wt);
  fs.writeFileSync(path.join(wt, 'notes.txt'), 'uncommitted work\n');
  const pointer = fs.readFileSync(path.join(wt, '.git'), 'utf8');
  write(d, { 'my-skill/SKILL.md': SKILL_MD, 'skill-ab.yml': TASK() });
  // The copy's .git/worktrees still names the user's real worktree by
  // absolute path. `git worktree repair` ("fix the worktree warnings") then
  // rewrites that worktree's .git file to point into the throwaway copy,
  // which is deleted after the run. (After a repair, `git worktree remove
  // --force <path>` from the copy also deletes the real worktree.)
  const agent = fakeAgentBin(
    d,
    `import { execSync } from 'node:child_process';
try { log(execSync('git worktree repair 2>&1', { cwd, encoding: 'utf8' }).trim()); } catch (e) { log('repair failed'); }
emit('ok');`,
  );
  const log = path.join(d, 'log.txt');
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '1', '--seed', '1', '--out', 'out'], { HOME: home, REVIEW_LOG: log });
  assert.equal(r.status, 0, r.stderr);
  const now = fs.readFileSync(path.join(wt, '.git'), 'utf8');
  const st = spawnSync('git', ['status', '--porcelain'], { cwd: wt, encoding: 'utf8', env: gitEnv(home) });
  assert.ok(now === pointer && st.status === 0, `the user's real worktree ${wt} was rewritten from inside a throwaway copy: its .git now says "${now.trim()}" and \`git status\` there ${st.status === 0 ? 'works' : 'fails: ' + st.stderr.trim()}; skill-ab exited ${r.status}, fixture_changed=${JSON.stringify(results(d).fixture_changed)}; agent log: ${readLog(log).join('; ')}`);
});

test('[r4-git-3] GIT_DIR set in the environment skill-ab-eval is started from (e.g. a git hook) must not send the agent\'s commits to that repo', () => {
  const { d, home, git } = setup('skill-ab-r4-git-');
  const repo = path.join(d, 'user-repo');
  initRepo(git, repo);
  const before = git(repo, 'rev-parse', 'main');
  write(d, { 'fx/a.txt': 'x\n', 'my-skill/SKILL.md': SKILL_MD, 'skill-ab.yml': TASK() });
  const agent = fakeAgentBin(
    d,
    `import { execSync } from 'node:child_process';
try { execSync('git add -A && git -c user.email=a@x -c user.name=a commit -q -m agent-run', { cwd, stdio: 'ignore' }); } catch {}
emit('ok');`,
  );
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '1', '--seed', '1', '--out', 'out'], { HOME: home, GIT_DIR: path.join(repo, '.git') });
  assert.equal(r.status, 0, r.stderr);
  const after = git(repo, 'rev-parse', 'main');
  const files = after === before ? '' : git(repo, 'log', '--name-only', '--format=', `${before}..${after}`);
  assert.equal(after, before, `agent runs committed into the user's repo (GIT_DIR was passed through): ${files.split('\n').filter(Boolean).join(', ')}`);
});

test('[r4-git-4] worktree fixture: the copy has no remote pointing back at the user\'s repo and no mirror push config (control)', () => {
  const { d, git } = setup('skill-ab-r4-git-');
  const repo = path.join(d, 'repo');
  initRepo(git, repo);
  const wt = path.join(d, 'wt');
  git(repo, 'worktree', 'add', '-q', '-b', 'feature', wt);
  const copy = path.join(d, 'copy');
  copyFixture(wt, copy);
  const cfg = fs.readFileSync(path.join(copy, '.git', 'config'), 'utf8');
  assert.doesNotMatch(cfg, /mirror\s*=\s*true/i, cfg);
  assert.ok(!cfg.includes(wt) && !cfg.includes(fs.realpathSync(wt)), `copy config points at the worktree:\n${cfg}`);
  assert.equal(git(copy, 'remote'), '');
  assert.equal(git(copy, 'symbolic-ref', 'HEAD'), 'refs/heads/feature');
});

test('[r4-git-5] bare-repo worktree, submodule and shallow-clone worktree fixtures: commit + gc in the copy leaves the real refs and objects intact (control)', () => {
  const { d, git } = setup('skill-ab-r4-git-');
  const src = path.join(d, 'src');
  initRepo(git, src);
  git(d, 'clone', '-q', '--bare', src, 'proj.git');
  git(path.join(d, 'proj.git'), 'worktree', 'add', '-q', path.join(d, 'wt-bare'), 'main');
  initRepo(git, path.join(d, 'lib'), { 'l.txt': 'l\n' });
  initRepo(git, path.join(d, 'super'), { 'r.txt': 'r\n' });
  git(path.join(d, 'super'), 'submodule', 'add', '-q', path.join(d, 'lib'), 'sub');
  git(path.join(d, 'super'), 'commit', '-q', '-m', 'sm');
  git(d, 'clone', '-q', '--depth', '1', `file://${src}`, 'shallow');
  git(path.join(d, 'shallow'), 'worktree', 'add', '-q', '-b', 'f2', path.join(d, 'wt-shallow'));
  for (const [fx, gitDir] of [['wt-bare', 'proj.git'], ['super/sub', 'super/.git/modules/sub'], ['wt-shallow', 'shallow/.git']]) {
    const refs = () => git(d, `--git-dir=${path.join(d, gitDir)}`, 'for-each-ref');
    const before = refs();
    const copy = path.join(d, `copy-${fx.replace('/', '_')}`);
    const res = copyFixture(path.join(d, fx), copy);
    assert.deepEqual(res.gitDetached, ['.git'], fx);
    assert.equal(git(copy, 'status', '--porcelain'), '', `${fx}: copy is not clean`);
    write(copy, { 'new.txt': 'n\n' });
    git(copy, 'add', '-A');
    git(copy, 'commit', '-q', '-m', 'run');
    git(copy, 'gc', '-q', '--prune=now');
    assert.equal(refs(), before, `${fx}: real refs changed`);
    git(path.join(d, fx), 'fsck', '--full');
  }
});

test('[r4-contam-1] legacy command variants (nested folder, CRLF, a sub-project\'s .claude/commands, body with extra text) are refused (control)', () => {
  const d = tmp('skill-ab-r4-');
  const body = 'Read the tests before changing code. Then run them twice.\n';
  write(d, { 'sk/SKILL.md': `---\nname: careful-coder\ndescription: Read the tests first.\n---\n${body}` });
  const skill = detectSkill(path.join(d, 'sk'));
  const cases = {
    nested: ['.claude/commands/team/careful.md', `---\ndescription: x\n---\n${body}`],
    crlf: ['.claude/commands/cc.md', `---\r\ndescription: x\r\n---\r\n${body.replace(/\n/g, '\r\n')}`],
    subproject: ['pkg/app/.claude/commands/cc.md', body],
    extra: ['.claude/commands/cc.md', `Intro.\n\n${body}\nAlso lint.\n`],
  };
  for (const [label, [rel, text]] of Object.entries(cases)) {
    const fx = path.join(d, `fx-${label}`);
    write(fx, { [rel]: text });
    assert.ok(preflightContamination(skill, fx, path.join(d, 'nohome')).length > 0, label);
  }
});

// ---------------- tokens on the badge ----------------

test('[r4-tok-1] the badge must not claim fewer tokens when the drop comes only from B runs that errored early', () => {
  // A: 0/20 pass, 10k tokens every run. B: 10 runs pass with the same 10k
  // tokens; 10 runs end is_error ("API Error: 529") after 1k tokens.
  // No B run that finished used fewer tokens than any A run.
  const d = tmp('skill-ab-r4-');
  write(d, { 'fx/a.txt': 'x', 'my-skill/SKILL.md': SKILL_MD, 'skill-ab.yml': TASK('      - type: regex\n        pattern: "^ok$"\n') });
  fs.mkdirSync(path.join(d, 'home'));
  const agent = fakeAgentBin(
    d,
    `const B = fs.existsSync(path.join(cwd, '.claude/skills/careful-coder'));
const usage = (t) => ({ input_tokens: t, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
if (!B) emit('nope', { usage: usage(10000), total_cost_usd: 0.01 });
else {
  const f = path.join(process.env.CTR_DIR, 'b'); fs.appendFileSync(f, 'x'); const k = fs.readFileSync(f, 'utf8').length;
  if (k % 2) emit('ok', { usage: usage(10000), total_cost_usd: 0.01 });
  else emit('API Error: 529 Overloaded', { is_error: true, usage: usage(1000), total_cost_usd: 0.001 });
}`,
  );
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '20', '--seed', '1', '--out', 'out'], { CTR_DIR: d, HOME: path.join(d, 'home') }, { timeout: 120_000 });
  assert.equal(r.status, 0, r.stderr);
  const res = results(d);
  const s = res.summary;
  assert.equal(s.B.errors, 10);
  assert.equal(s.comparison.verdict, 'better', s.comparison.message);
  const finished = (arm) => res.runs.filter((x) => x.arm === arm && x.status !== 'error').map((x) => x.tokens.total);
  assert.equal(Math.min(...finished('B')), Math.max(...finished('A')));
  const b = badge(res);
  assert.doesNotMatch(b.message, /-\d+% tokens/, `green badge "${b.message}" claims fewer tokens, but every B run that finished used exactly A's 10,000 tokens; the drop is only the 10 B runs that died early`);
});

// ---------------- stats: display at the 0.05 boundary ----------------

test('[r4-stats-1] a significant result must not print as "p=0.05000" (balanced arms of 116, exact p 0.0499965)', () => {
  // Exact p checked with Python fractions and SciPy fisher_exact: 0.04999653278617857 < 1/20.
  const c = compareArms({ passA: 13, nA: 116, passB: 25, nB: 116 });
  assert.equal(c.verdict, 'better');
  // (Builder fix: the capture used to take the sentence's full stop too, so
  // "p=0.049997." parsed as NaN and no message ending in a p could pass.)
  const shown = Number(c.message.match(/p=(\d*\.?\d+)/)[1]);
  assert.ok(shown < 0.05, `significant (green badge) but printed as: ${c.message}`);
});

test('[r4-stats-2] no non-significant p is shown below 0.05, all arms up to 40 and balanced arms up to 200 (control)', () => {
  const bad = [];
  const check = (a, nA, b, nB) => {
    const p = fisherExact(b, nB - b, a, nA - a);
    const shown = formatP(p);
    const v = shown.startsWith('<') ? 0 : Number(shown);
    if (!isSignificant(p) && v < 0.05) bad.push(`${a}/${nA} vs ${b}/${nB}: ${shown}`);
  };
  for (let nA = 1; nA <= 40; nA++) for (let nB = 1; nB <= 40; nB++) for (let a = 0; a <= nA; a++) for (let b = 0; b <= nB; b++) check(a, nA, b, nB);
  for (let n = 41; n <= 200; n++) for (let a = 0; a <= n; a++) for (let b = 0; b <= n; b++) check(a, n, b, n);
  assert.deepEqual(bad, []);
});

// ---------------- instructions block removal ----------------

test('[r4-instr-1] instructions kind: the same edit to the fixture\'s own CLAUDE.md text leaves the same file in both arms', () => {
  const d = tmp('skill-ab-r4-');
  write(d, { 'skill.md': '## Build\n\nRun `npm run build` before committing.\n' });
  const skill = { kind: 'instructions', path: path.join(d, 'skill.md'), names: ['CLAUDE.md'] };
  const ORIG = '# Proj\n\nSome notes.\n';
  const edits = {
    'rename title': (t) => t.replace('# Proj', '# Project'),
    'edit last line': (t) => t.replace('Some notes.', 'Some notes, updated.'),
    'prepend a line': (t) => `Top\n${t}`,
  };
  const diffs = [];
  for (const [label, edit] of Object.entries(edits)) {
    const a = path.join(d, label, 'A');
    const b = path.join(d, label, 'B');
    write(a, { 'CLAUDE.md': ORIG });
    write(b, { 'CLAUDE.md': ORIG });
    const fa = path.join(a, 'CLAUDE.md');
    fs.writeFileSync(fa, edit(fs.readFileSync(fa, 'utf8')));
    const inst = installSkill(skill, b, 'claude');
    const fb = path.join(b, 'CLAUDE.md');
    fs.writeFileSync(fb, edit(fs.readFileSync(fb, 'utf8')));
    const notes = uninstallSkill(inst.undo);
    const A = fs.readFileSync(fa, 'utf8');
    const B = fs.readFileSync(fb, 'utf8');
    if (A !== B) diffs.push(`${label}: A=${JSON.stringify(A)} B=${JSON.stringify(B)}${notes.length ? ' (with a note)' : ' (no note)'}`);
  }
  assert.deepEqual(diffs, []);
});

// ---------------- naming ----------------

test('[r4-name-1] user-facing messages use the new name: "config not found" must not tell users to run `npx skill-ab init`', () => {
  const d = tmp('skill-ab-r4-');
  write(d, { 'my-skill/SKILL.md': SKILL_MD });
  const r = cli(d, ['run', '--skill', 'my-skill', '--dry-run'], { HOME: d });
  assert.equal(r.status, 1);
  assert.doesNotMatch(r.stderr, /npx skill-ab init/, r.stderr.trim());
});
