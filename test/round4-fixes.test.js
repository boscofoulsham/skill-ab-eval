// Builder tests for the round-4 review fixes, beyond the review's own tests
// in test/review/round4.test.js: git variables from the calling shell never
// reach agents or graders, worktree links inside a fixture point at the copy,
// the instructions block comes out with the file's own trailing whitespace,
// and a significant p never prints as 0.05 or more.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmp, write } from './helpers.js';
import { copyFixture, withoutRepoGitEnv, REPO_GIT_ENV } from '../src/fixture.js';
import { installSkill, uninstallSkill } from '../src/skill.js';
import { fisherExact, isSignificant, formatP } from '../src/stats.js';

const BIN = fileURLToPath(new URL('../bin/skill-ab.js', import.meta.url));

function gitEnv(home) {
  return { ...withoutRepoGitEnv(process.env), HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' };
}
function gitIn(home) {
  return (cwd, ...args) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: gitEnv(home) });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
}

test('withoutRepoGitEnv drops every repo-locating variable (git rev-parse --local-env-vars) and keeps the rest', () => {
  const env = { PATH: '/bin', HOME: '/h', GIT_AUTHOR_NAME: 'a', GIT_CONFIG_KEY_0: 'core.worktree', GIT_CONFIG_VALUE_0: '/x', GIT_CONFIG_NOSYSTEM: '1' };
  for (const k of REPO_GIT_ENV) env[k] = '/somewhere';
  const out = withoutRepoGitEnv(env);
  assert.deepEqual(Object.keys(out).sort(), ['GIT_AUTHOR_NAME', 'GIT_CONFIG_NOSYSTEM', 'HOME', 'PATH']);
  // The list matches what this machine's git says it clears.
  const r = spawnSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' });
  if (r.status === 0) for (const k of r.stdout.split('\n').filter(Boolean)) assert.ok(REPO_GIT_ENV.includes(k), k);
});

test('GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE from the calling shell reach neither the agent nor the graders', () => {
  const d = tmp('skill-ab-r4fix-');
  const home = path.join(d, 'home');
  fs.mkdirSync(home);
  const git = gitIn(home);
  const user = path.join(d, 'user-repo');
  fs.mkdirSync(user);
  git(user, 'init', '-q', '-b', 'main');
  write(user, { 'u.txt': 'u\n' });
  git(user, 'add', '-A');
  git(user, 'commit', '-q', '-m', 'init');
  const before = git(user, 'rev-parse', 'HEAD');
  const fx = path.join(d, 'fx');
  fs.mkdirSync(fx);
  git(fx, 'init', '-q', '-b', 'main');
  write(fx, { 'a.txt': 'a\n' });
  git(fx, 'add', '-A');
  git(fx, 'commit', '-q', '-m', 'fx');
  write(d, {
    'sk/SKILL.md': '---\nname: careful-coder\ndescription: Read the tests first.\n---\nRead the tests before changing code.\n',
    'skill-ab.yml':
      'tasks:\n  - id: t\n    prompt: do it\n    fixture: fx\n    graders:\n' +
      // The grader's git must see the copy's own repo, with the agent's commit on top.
      '      - type: command\n        run: test -z "$GIT_DIR$GIT_WORK_TREE$GIT_INDEX_FILE" && test "$(git rev-parse --absolute-git-dir)" = "$PWD/.git" && test "$(git log -1 --format=%s)" = agent\n' +
      '    dry_run:\n      solve: git add -A && git -c user.name=a -c user.email=a@x commit -q --allow-empty -m agent\n',
  });
  const r = spawnSync(process.execPath, [BIN, 'run', '--skill', 'sk', '--dry-run', '--n', '3', '--seed', '2', '--out', 'out'], {
    cwd: d,
    encoding: 'utf8',
    env: { ...gitEnv(home), GIT_DIR: path.join(user, '.git'), GIT_WORK_TREE: user, GIT_INDEX_FILE: path.join(user, '.git', 'index') },
    timeout: 120_000,
  });
  assert.equal(r.status, 0, r.stderr);
  const res = JSON.parse(fs.readFileSync(path.join(d, 'out', 'results.json'), 'utf8'));
  // The fake agent only runs `solve` in some runs; every run that did must pass the grader.
  const solved = res.runs.filter((x) => x.graders.length && x.graders[0].pass);
  assert.ok(solved.length > 0, JSON.stringify(res.runs.map((x) => x.graders)));
  for (const x of res.runs) if (x.graders.length && !x.graders[0].pass) assert.doesNotMatch(x.graders[0].detail, /not a git repository|user-repo/);
  assert.equal(git(user, 'rev-parse', 'HEAD'), before, "a run committed into the calling shell's repo");
  assert.deepEqual(res.fixture_changed, []);
});

test('a linked worktree INSIDE the fixture: the copy\'s link points at the copy, and `git worktree repair` there leaves the original alone', () => {
  const d = tmp('skill-ab-r4fix-');
  const home = path.join(d, 'home');
  fs.mkdirSync(home);
  const git = gitIn(home);
  const fx = path.join(d, 'fx');
  fs.mkdirSync(fx);
  git(fx, 'init', '-q', '-b', 'main');
  write(fx, { 'a.txt': 'a\n', '.gitignore': 'wt/\n' });
  git(fx, 'add', '-A');
  git(fx, 'commit', '-q', '-m', 'init');
  git(fx, 'worktree', 'add', '-q', '-b', 'inner', path.join(fx, 'wt'));
  const outside = path.join(d, 'outside-wt');
  git(fx, 'worktree', 'add', '-q', '-b', 'outer', outside);
  const origInner = fs.readFileSync(path.join(fx, 'wt', '.git'), 'utf8');
  const origOuter = fs.readFileSync(path.join(outside, '.git'), 'utf8');

  const copy = path.join(d, 'copy');
  const res = copyFixture(fx, copy);
  assert.deepEqual(res.worktreeLinksDropped.map((w) => w.admin), ['.git/worktrees/outside-wt']);
  assert.equal(res.worktreeLinksDropped[0].worktree, path.join(fs.realpathSync(outside), '.git'));
  assert.equal(fs.readFileSync(path.join(copy, '.git', 'worktrees', 'wt', 'gitdir'), 'utf8').trim(), path.join(copy, 'wt', '.git'));
  const list = git(copy, 'worktree', 'list', '--porcelain');
  assert.match(list, new RegExp(`worktree ${path.join(copy, 'wt')}\\n`));
  assert.doesNotMatch(list, /outside-wt/);
  git(copy, 'worktree', 'repair');
  git(path.join(copy, 'wt'), 'worktree', 'repair');
  assert.equal(fs.readFileSync(path.join(fx, 'wt', '.git'), 'utf8'), origInner);
  assert.equal(fs.readFileSync(path.join(outside, '.git'), 'utf8'), origOuter);
  // The copy's inner worktree works and is on its own branch.
  assert.equal(git(path.join(copy, 'wt'), 'symbolic-ref', 'HEAD'), 'refs/heads/inner');
  // `remove` from the copy only removes the copy's worktree.
  git(copy, 'worktree', 'remove', '--force', path.join(copy, 'wt'));
  assert.ok(fs.existsSync(path.join(fx, 'wt', 'a.txt')));
  assert.equal(git(outside, 'status', '--porcelain'), '');
});

test('instructions block: taking it out restores the fixture file\'s own trailing whitespace (none, one, several, CRLF)', () => {
  const d = tmp('skill-ab-r4fix-');
  write(d, { 'skill.md': 'Run `npm run build` before committing. $& $1\n' });
  const skill = { kind: 'instructions', path: path.join(d, 'skill.md'), names: ['CLAUDE.md'] };
  const origs = ['# P\n\nNotes.', '# P\n\nNotes.\n', '# P\n\nNotes.\n\n\n', '# P\r\n\r\nNotes.\r\n', '# P\n\nNotes.  \n'];
  const edits = [(t) => t.replace('# P', '# Project'), (t) => `${t}More.\n`, (t) => t];
  let i = 0;
  for (const orig of origs) {
    for (const edit of edits) {
      const a = write(path.join(d, String(i)), { 'A/CLAUDE.md': orig, 'B/CLAUDE.md': orig });
      i++;
      const fa = path.join(a, 'A', 'CLAUDE.md');
      const fb = path.join(a, 'B', 'CLAUDE.md');
      fs.writeFileSync(fa, edit(fs.readFileSync(fa, 'utf8')));
      const inst = installSkill(skill, path.join(a, 'B'), 'claude');
      fs.writeFileSync(fb, edit(fs.readFileSync(fb, 'utf8')));
      assert.deepEqual(uninstallSkill(inst.undo), []);
      assert.equal(fs.readFileSync(fb, 'utf8'), fs.readFileSync(fa, 'utf8'), JSON.stringify({ orig, edit: String(edit) }));
    }
  }
});

test('a significant p never prints as 0.05 or more (all arms up to 25, balanced 100 to 130)', () => {
  const bad = [];
  const check = (a, nA, b, nB) => {
    const p = fisherExact(b, nB - b, a, nA - a);
    if (!isSignificant(p) || p < 0.0495) return;
    const shown = formatP(p);
    if (!(Number(shown) < 0.05)) bad.push(`${a}/${nA} vs ${b}/${nB}: p=${p} shown ${shown}`);
  };
  // (The balanced range holds 13/116 vs 25/116, p=0.0499965, which used to print as 0.05000.)
  for (let nA = 1; nA <= 25; nA++) for (let nB = 1; nB <= 25; nB++) for (let a = 0; a <= nA; a++) for (let b = 0; b <= nB; b++) check(a, nA, b, nB);
  for (let n = 100; n <= 130; n++) for (let a = 0; a <= n; a++) for (let b = 0; b <= n; b++) check(a, n, b, n);
  assert.deepEqual(bad, []);
});
