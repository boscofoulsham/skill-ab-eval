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
