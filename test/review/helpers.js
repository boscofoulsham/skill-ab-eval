// Helpers for the independent review tests (test/review/).
// Run with: node --test test/review/*.test.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const BIN = path.join(ROOT, 'bin', 'skill-ab.js');

const created = [];
process.on('exit', () => {
  for (const d of created) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

export function tmp(prefix = 'skill-ab-review-') {
  const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  created.push(d);
  return d;
}

export function write(dir, files) {
  for (const [rel, body] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  }
  return dir;
}

export const SKILL_MD = '---\nname: careful-coder\ndescription: Read the tests first.\n---\nRead the tests before changing code.\n';

// A stand-in agent binary (used with --agent-bin, i.e. NOT dry-run, so the
// real code path is exercised). `body` is JS that runs with these in scope:
//   argv, cwd, prompt, fs, path, emit(text), log(line)
// emit() prints a real-shaped `claude -p --output-format json` result.
// log() appends a line to $REVIEW_LOG (absolute path) so tests can see what
// each agent run saw.
export function fakeAgentBin(dir, body, name = 'agent.mjs') {
  const p = path.join(dir, name);
  fs.writeFileSync(
    p,
    `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
const argv = process.argv.slice(2);
const cwd = process.cwd();
const prompt = argv[0] === 'exec' ? argv[argv.length - 1] : argv[argv.indexOf('-p') + 1];
const log = (line) => { if (process.env.REVIEW_LOG) fs.appendFileSync(process.env.REVIEW_LOG, line + '\\n'); };
const emit = (text, extra = {}) => process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: text, total_cost_usd: 0.001, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, ...extra }) + '\\n');
${body}
`,
  );
  fs.chmodSync(p, 0o755);
  return p;
}

export function cli(cwd, args, env = {}, opts = {}) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...env }, timeout: opts.timeout ?? 60_000 });
}

export function cliAsync(cwd, args, env = {}) {
  return spawn(process.execPath, [BIN, ...args], { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
}

export function readLog(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : [];
}

export function results(dir, out = 'out') {
  return JSON.parse(fs.readFileSync(path.join(dir, out, 'results.json'), 'utf8'));
}

export function yml(tasks, extra = '') {
  return `${extra}tasks:\n${tasks}`;
}
