import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { claude, codex } from '../src/agents.js';
import { FIXTURES } from './helpers.js';

const read = (f) => fs.readFileSync(path.join(FIXTURES, f), 'utf8');

test('claude args: headless JSON, no session files, acceptEdits by default', () => {
  const a = claude.buildArgs({ prompt: 'do it' });
  assert.deepEqual(a.slice(0, 2), ['-p', 'do it']);
  assert.ok(a.includes('--output-format') && a[a.indexOf('--output-format') + 1] === 'json');
  assert.ok(a.includes('--no-session-persistence'));
  assert.equal(a[a.indexOf('--permission-mode') + 1], 'acceptEdits');
});

test('claude args: user permission mode replaces the default', () => {
  const a = claude.buildArgs({ prompt: 'x', extraArgs: ['--permission-mode', 'auto', '--model', 'sonnet'] });
  assert.equal(a.filter((x) => x === '--permission-mode').length, 1);
  assert.equal(a[a.indexOf('--permission-mode') + 1], 'auto');
  assert.ok(a.includes('sonnet'));
});

test('claude judge args: no tools', () => {
  const a = claude.buildArgs({ prompt: 'judge', judge: true, extraArgs: ['--model', 'x'] });
  assert.equal(a[a.indexOf('--tools') + 1], '');
  assert.ok(!a.includes('--permission-mode'));
});

test('claude parse: real auth-error output from claude 2.1.333 is an error, not a fail', () => {
  const r = claude.parse(read('claude-result-auth-error.json'));
  assert.match(r.error, /Authentication error/);
});

test('claude parse: success result, tokens from modelUsage (all models), cost', () => {
  const r = claude.parse(read('claude-result-success.json'));
  assert.equal(r.error, undefined);
  assert.match(r.finalText, /off-by-one/);
  assert.equal(r.costUsd, 0.08412);
  assert.equal(r.turns, 6);
  assert.equal(r.tokens.input, 912);
  assert.equal(r.tokens.output, 1540);
  assert.equal(r.tokens.cacheRead, 61200);
  assert.equal(r.tokens.cacheWrite, 9120);
  assert.equal(r.tokens.total, 912 + 1540 + 61200 + 9120);
});

test('claude parse: falls back to usage when modelUsage is empty', () => {
  const j = JSON.parse(read('claude-result-success.json'));
  j.modelUsage = {};
  const r = claude.parse(JSON.stringify(j));
  assert.equal(r.tokens.total, 12 + 1480 + 61200 + 9120);
});

test('claude parse: max turns / budget is a task failure (graders decide), not an error', () => {
  const j = { type: 'result', subtype: 'error_max_turns', is_error: true, num_turns: 30, total_cost_usd: 0.5, usage: { input_tokens: 10, output_tokens: 10 }, errors: [] };
  const r = claude.parse(JSON.stringify(j));
  assert.equal(r.error, undefined);
  assert.equal(r.stopReason, 'error_max_turns');
});

test('claude parse: error_during_execution is an error', () => {
  const r = claude.parse(JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['boom'] }));
  assert.equal(r.error, 'boom');
});

test('claude parse: stream-json style output and noise before the JSON', () => {
  const lines = ['warning: something', JSON.stringify({ type: 'system', subtype: 'init' }), read('claude-result-success.json').trim()].join('\n');
  assert.match(claude.parse(lines).finalText, /off-by-one/);
  assert.match(claude.parse('').error, /no JSON result/);
  assert.match(claude.parse('hello').error, /no JSON result/);
});

test('codex args: exec --json, workspace-write sandbox, prompt last', () => {
  const a = codex.buildArgs({ prompt: 'fix it', extraArgs: ['-m', 'gpt-5'] });
  assert.equal(a[0], 'exec');
  assert.ok(a.includes('--json') && a.includes('--skip-git-repo-check') && a.includes('--ephemeral'));
  assert.equal(a[a.indexOf('--sandbox') + 1], 'workspace-write');
  assert.equal(a[a.length - 1], 'fix it');
  const b = codex.buildArgs({ prompt: 'p', extraArgs: ['--sandbox', 'danger-full-access'] });
  assert.equal(b.filter((x) => x === '--sandbox').length, 1);
  const j = codex.buildArgs({ prompt: 'p', judge: true, extraArgs: ['--sandbox', 'danger-full-access'] });
  assert.equal(j[j.indexOf('--sandbox') + 1], 'read-only');
});

test('codex parse: docs-shaped event stream', () => {
  const r = codex.parse(read('codex-exec.jsonl'));
  assert.equal(r.error, undefined);
  assert.equal(r.finalText, 'Repo contains docs, sdk, and examples directories.');
  assert.equal(r.tokens.total, 24763 + 122);
  assert.equal(r.tokens.cacheRead, 24448);
  assert.equal(r.costUsd, null);
});

test('codex parse: turn.failed is an error; reconnect notices alone are not', () => {
  assert.match(codex.parse(read('codex-exec-failed.jsonl')).error, /401/);
  const ok = read('codex-exec.jsonl').replace('{"type":"turn.started"}', '{"type":"turn.started"}\n{"type":"error","message":"Reconnecting... 1/5"}');
  assert.equal(codex.parse(ok).error, undefined);
  assert.match(codex.parse('not json').error, /no JSON events/);
});
