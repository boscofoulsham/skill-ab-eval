import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { copyFixture, fingerprint } from '../src/fixture.js';
import { tmp, write } from './helpers.js';

test('copies files, folders, modes, unicode and spaces in names', () => {
  const src = write(tmp(), { 'a b/ünï cødé.txt': 'x', 'run.sh': '#!/bin/sh\necho hi\n', '.hidden/x': '1' });
  fs.chmodSync(path.join(src, 'run.sh'), 0o755);
  const dest = path.join(tmp(), 'work');
  copyFixture(src, dest);
  assert.equal(fs.readFileSync(path.join(dest, 'a b/ünï cødé.txt'), 'utf8'), 'x');
  assert.equal(fs.statSync(path.join(dest, 'run.sh')).mode & 0o777, 0o755);
  assert.ok(fs.existsSync(path.join(dest, '.hidden/x')));
  assert.equal(fingerprint(src), fingerprint(dest));
});

test('keeps internal relative symlinks, skips ones that escape the fixture', () => {
  const outside = write(tmp(), { 'secret.txt': 'do not touch' });
  const src = write(tmp(), { 'real.txt': 'r' });
  fs.symlinkSync('real.txt', path.join(src, 'inside-link'));
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(src, 'abs-link'));
  fs.symlinkSync('../' + path.basename(outside) + '/secret.txt', path.join(src, 'rel-escape'));
  const dest = path.join(tmp(), 'work');
  const { skipped } = copyFixture(src, dest);
  assert.equal(fs.readlinkSync(path.join(dest, 'inside-link')), 'real.txt');
  assert.ok(!fs.existsSync(path.join(dest, 'abs-link')));
  assert.ok(!fs.existsSync(path.join(dest, 'rel-escape')));
  assert.deepEqual(skipped.sort(), ['abs-link', 'rel-escape']);
});

test('refuses to copy over an existing path', () => {
  const src = write(tmp(), { a: '1' });
  assert.throws(() => copyFixture(src, tmp()), /existing path/);
});

test('fingerprint changes on edit, add, delete and chmod', () => {
  const d = write(tmp(), { 'a.txt': '1', 'sub/b.txt': '2' });
  const f0 = fingerprint(d);
  fs.writeFileSync(path.join(d, 'a.txt'), '9');
  const f1 = fingerprint(d);
  assert.notEqual(f0, f1);
  fs.writeFileSync(path.join(d, 'new.txt'), '');
  const f2 = fingerprint(d);
  assert.notEqual(f1, f2);
  fs.rmSync(path.join(d, 'new.txt'));
  assert.equal(fingerprint(d), f1);
  fs.chmodSync(path.join(d, 'a.txt'), 0o600);
  assert.notEqual(fingerprint(d), f1);
});

import { spawnSync } from 'node:child_process';
import { outsideGitPointers, GitCopyError } from '../src/fixture.js';

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.email=t@x', '-c', 'user.name=t', '-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

test('a submodule checkout as the fixture: the copy is a standalone repo; commits there never reach the original', () => {
  const d = tmp();
  const sub = path.join(d, 'sub');
  fs.mkdirSync(sub);
  git(sub, 'init', '-q', '-b', 'main');
  write(sub, { 's.txt': 's\n' });
  git(sub, 'add', '-A');
  git(sub, 'commit', '-q', '-m', 's');
  const sup = path.join(d, 'sup');
  fs.mkdirSync(sup);
  git(sup, 'init', '-q', '-b', 'main');
  git(sup, 'submodule', 'add', '-q', '../sub', 'mod');
  git(sup, 'commit', '-q', '-m', 'add');
  const mod = path.join(sup, 'mod');
  assert.equal(outsideGitPointers(mod).length, 1);
  // The superproject itself holds its submodule's repo: nothing points outside.
  assert.equal(outsideGitPointers(sup).length, 0);
  const before = git(mod, 'rev-parse', 'HEAD');
  const dest = path.join(tmp(), 'work');
  const res = copyFixture(mod, dest);
  assert.deepEqual(res.gitDetached, ['.git']);
  assert.ok(fs.statSync(path.join(dest, '.git')).isDirectory());
  assert.equal(git(dest, 'status', '--porcelain'), '');
  write(dest, { 'new.txt': 'n' });
  git(dest, 'add', '-A');
  git(dest, 'commit', '-q', '-m', 'from a run');
  assert.equal(git(mod, 'rev-parse', 'HEAD'), before);
  // A copy of the superproject keeps its relative pointer, now into the copy.
  const supCopy = path.join(tmp(), 'work');
  copyFixture(sup, supCopy);
  assert.equal(fs.readFileSync(path.join(supCopy, 'mod/.git'), 'utf8').trim(), 'gitdir: ../.git/modules/mod');
});

test('a worktree pointer whose repo is gone fails with a clear message, not a half copy', () => {
  const src = write(tmp(), { 'a.txt': 'x', '.git': 'gitdir: /nonexistent/repo/.git/worktrees/x\n' });
  const dest = path.join(tmp(), 'work');
  assert.throws(() => copyFixture(src, dest), (e) => e instanceof GitCopyError && /git worktree or submodule/.test(e.message) && /plain clone/.test(e.message));
  assert.equal(fs.existsSync(path.join(dest, '.git')), false);
});
