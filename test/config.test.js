import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { validateConfig, loadConfig, ConfigError } from '../src/config.js';
import { CONFIG_TEMPLATE, initProject } from '../src/init.js';
import { tmp, write } from './helpers.js';

test('init template parses and validates', () => {
  const d = tmp();
  initProject(d);
  const c = loadConfig(path.join(d, 'skill-ab.yml'));
  assert.deepEqual(c.tasks.map((t) => t.id), ['fix-bug', 'changelog', 'answer']);
  assert.equal(c.tasks[1].graders[1].pattern, '^## 0\\.1\\.0');
  assert.equal(c.tasks[2].graders[0].pattern, '^\\W*sum\\W*$');
  assert.match(c.tasks[0].dryRun.solve, /sed -i.bak/);
  assert.ok(c.tasks[0].fixture.endsWith(path.join('skill-ab-fixtures', 'calc')));
  assert.ok(CONFIG_TEMPLATE.includes('llm_judge'));
});

test('init refuses to overwrite without --force', () => {
  const d = write(tmp(), { 'skill-ab.yml': 'mine' });
  const r = initProject(d);
  assert.equal(r.ok, false);
  assert.deepEqual(r.existing, ['skill-ab.yml']);
  assert.equal(initProject(d, { force: true }).ok, true);
});

test('defaults: single grader key, timeout, task ids', () => {
  const c = validateConfig({ tasks: [{ prompt: 'hi', grader: { type: 'regex', pattern: 'x' } }] }, '/tmp');
  assert.equal(c.tasks[0].id, 'task-1');
  assert.equal(c.tasks[0].timeout, 600);
  assert.equal(c.tasks[0].graders[0].target, 'output');
  assert.equal(c.tasks[0].fixture, null);
});

const bad = [
  [{}, /tasks/],
  [{ tasks: [] }, /tasks/],
  [{ tasks: [{ prompt: '' , grader: { type: 'regex', pattern: 'x' } }] }, /prompt/],
  [{ tasks: [{ prompt: '--help', grader: { type: 'regex', pattern: 'x' } }] }, /start with "-"/],
  [{ tasks: [{ prompt: 'p' }] }, /grader/],
  [{ tasks: [{ prompt: 'p', grader: { type: 'vibes' } }] }, /unknown grader type/],
  [{ tasks: [{ prompt: 'p', grader: { type: 'regex', pattern: '(' } }] }, /bad regex/],
  [{ tasks: [{ prompt: 'p', grader: { type: 'regex', pattern: 'x', target: 'stdout' } }] }, /target/],
  [{ tasks: [{ prompt: 'p', grader: { type: 'file_exists', path: '../../etc/passwd' } }] }, /inside the task/],
  [{ tasks: [{ prompt: 'p', grader: { type: 'file_exists', path: '/etc/passwd' } }] }, /inside the task/],
  [{ tasks: [{ prompt: 'p', grader: { type: 'command' } }] }, /run/],
  [{ tasks: [{ prompt: 'p', grader: { type: 'llm_judge' } }] }, /rubric/],
  [{ tasks: [{ id: 'a', prompt: 'p', grader: { type: 'regex', pattern: 'x' } }, { id: 'a', prompt: 'p', grader: { type: 'regex', pattern: 'x' } }] }, /duplicate/],
  [{ tasks: [{ id: '../evil', prompt: 'p', grader: { type: 'regex', pattern: 'x' } }] }, /id/],
  [{ tasks: [{ prompt: 'p', fixture: 'nope', grader: { type: 'regex', pattern: 'x' } }] }, /fixture folder not found/],
  [{ timeout: -1, tasks: [{ prompt: 'p', grader: { type: 'regex', pattern: 'x' } }] }, /timeout/],
  [{ agent_args: { gemini: [] }, tasks: [{ prompt: 'p', grader: { type: 'regex', pattern: 'x' } }] }, /unknown agent/],
  [{ agent_args: { claude: '--model x' }, tasks: [{ prompt: 'p', grader: { type: 'regex', pattern: 'x' } }] }, /list of strings/],
];
for (const [doc, re] of bad) {
  test(`rejects ${JSON.stringify(doc).slice(0, 70)}`, () => {
    assert.throws(() => validateConfig(doc, tmp()), (e) => e instanceof ConfigError && re.test(e.message));
  });
}

test('loadConfig: missing file and YAML errors are readable', () => {
  assert.throws(() => loadConfig('/nonexistent/skill-ab.yml'), /run `npx skill-ab-eval init`/);
  const d = write(tmp(), { 'skill-ab.yml': 'tasks: [\n' });
  assert.throws(() => loadConfig(path.join(d, 'skill-ab.yml')), /YAML error/);
});

test('the skill-ab.yml example in the README is valid', () => {
  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const block = readme.match(/### Tasks \(`skill-ab.yml`\)\n\n```yaml\n([\s\S]*?)```/)[1];
  const d = tmp();
  initProject(d);
  fs.writeFileSync(path.join(d, 'readme.yml'), block);
  const c = loadConfig(path.join(d, 'readme.yml'));
  assert.deepEqual(c.tasks[0].graders.map((g) => g.type), ['command', 'regex', 'file_exists', 'llm_judge']);
  assert.deepEqual(c.agentArgs.claude, ['--model', 'sonnet', '--allowedTools', 'Bash(node *)']);
});

test('timeouts too big for Node timers are rejected', () => {
  assert.throws(() => validateConfig({ timeout: 3_000_000, tasks: [{ prompt: 'p', grader: { type: 'regex', pattern: 'x' } }] }, tmp()), /at most 604800/);
  assert.throws(() => validateConfig({ tasks: [{ prompt: 'p', grader: { type: 'command', run: 'x', timeout: 1e9 } }] }, tmp()), /at most/);
});
