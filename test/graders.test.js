import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runGrader, buildJudgePrompt, parseJudgeVerdict } from '../src/graders.js';
import { tmp, write } from './helpers.js';

const ctx = (workdir, finalText = '') => ({ workdir, finalText, env: process.env });

test('command grader: exit code decides, runs in the working copy', async () => {
  const d = write(tmp(), { 'ok.txt': 'hi' });
  assert.equal((await runGrader({ type: 'command', run: 'test -f ok.txt', timeout: 10 }, ctx(d))).pass, true);
  const r = await runGrader({ type: 'command', run: 'echo nope >&2; exit 3', timeout: 10 }, ctx(d));
  assert.equal(r.pass, false);
  assert.match(r.detail, /exited 3: nope/);
});

test('command grader: timeout is a fail, not a hang', async () => {
  const d = tmp();
  const t0 = Date.now();
  const r = await runGrader({ type: 'command', run: 'sleep 30', timeout: 0.3 }, ctx(d));
  assert.equal(r.pass, false);
  assert.match(r.detail, /timed out/);
  assert.ok(Date.now() - t0 < 10_000);
});

test('regex grader: output and file targets, flags, negate', async () => {
  const d = write(tmp(), { 'CHANGELOG.md': '# Changelog\n\n## 0.1.0\n- fix\n' });
  const g = (o) => runGrader({ type: 'regex', flags: '', target: 'output', negate: false, ...o }, ctx(d, 'The answer is SUM'));
  assert.equal((await g({ pattern: 'sum', flags: 'i' })).pass, true);
  assert.equal((await g({ pattern: 'sum' })).pass, false);
  assert.equal((await g({ pattern: '^## 0\\.1\\.0', flags: 'm', target: 'file:CHANGELOG.md' })).pass, true);
  assert.equal((await g({ pattern: '^## 0\\.1\\.0', target: 'file:CHANGELOG.md' })).pass, false);
  assert.equal((await g({ pattern: 'TODO', target: 'file:CHANGELOG.md', negate: true })).pass, true);
  const missing = await g({ pattern: 'x', target: 'file:nope.md' });
  assert.equal(missing.pass, false);
  assert.match(missing.detail, /not found/);
});

test('file_exists grader: all paths must exist', async () => {
  const d = write(tmp(), { 'a.txt': '', 'dir/b.txt': '' });
  assert.equal((await runGrader({ type: 'file_exists', paths: ['a.txt', 'dir/b.txt'] }, ctx(d))).pass, true);
  const r = await runGrader({ type: 'file_exists', paths: ['a.txt', 'c.txt'] }, ctx(d));
  assert.equal(r.pass, false);
  assert.match(r.detail, /missing: c.txt/);
});

test('llm_judge grader: prompt includes rubric, answer and files; verdict parsed', async () => {
  const d = write(tmp(), { 'out.md': 'file body here' });
  const g = { type: 'llm_judge', rubric: 'Must mention sums.', files: ['out.md', 'gone.md'], timeout: 5 };
  const p = buildJudgePrompt(g, ctx(d, 'it adds numbers'));
  assert.match(p, /Must mention sums/);
  assert.match(p, /it adds numbers/);
  assert.match(p, /file body here/);
  assert.match(p, /File gone.md:\n<<<\n\(file does not exist\)/);
  let seen;
  const judge = async (prompt) => {
    seen = prompt;
    return { finalText: '**PASS** it mentions sums' };
  };
  const r = await runGrader(g, { ...ctx(d, 'x'), judge });
  assert.equal(r.pass, true);
  assert.ok(seen.startsWith('skill-ab judge'));
  const f = await runGrader(g, { ...ctx(d), judge: async () => ({ finalText: 'FAIL: no' }) });
  assert.equal(f.pass, false);
  assert.equal(f.error, undefined);
});

test('llm_judge grader: unusable judge answers are errors, not fails', async () => {
  const g = { type: 'llm_judge', rubric: 'r', files: [], timeout: 5 };
  const d = tmp();
  const a = await runGrader(g, { ...ctx(d), judge: async () => ({ finalText: 'I think it is fine' }) });
  assert.equal(a.error, true);
  const b = await runGrader(g, { ...ctx(d), judge: async () => ({ error: 'auth' }) });
  assert.equal(b.error, true);
  const c = await runGrader(g, ctx(d));
  assert.equal(c.error, true);
});

test('parseJudgeVerdict', () => {
  assert.equal(parseJudgeVerdict('PASS'), 'PASS');
  assert.equal(parseJudgeVerdict('  fail - nope'), 'FAIL');
  assert.equal(parseJudgeVerdict('"PASS"'), 'PASS');
  assert.equal(parseJudgeVerdict('PASSED'), null);
  assert.equal(parseJudgeVerdict('The verdict is PASS'), null);
  assert.equal(parseJudgeVerdict(undefined), null);
});
