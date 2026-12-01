#!/usr/bin/env node
// A stand-in for `claude -p` / `codex exec` used by --dry-run and the tests.
// It spends no tokens. It accepts the same argv skill-ab passes to the real
// agents and prints output in the same shape, so the real parsers are used.
//
// Behaviour:
// - "With skill" means the working dir has an installed skill or instructions
//   file (.claude/skills, CLAUDE.md, .agents/skills, AGENTS.md).
// - It succeeds with probability SKILL_AB_FAKE_P_WITH (default 0.85) when the
//   skill is present and SKILL_AB_FAKE_P_WITHOUT (default 0.45) otherwise.
// - On success it runs SKILL_AB_FAKE_SOLVE (a shell command, from the task's
//   dry_run.solve) in the working dir and reports its stdout as the answer.
// - SKILL_AB_FAKE_MODE=error|garbage|hang|crash simulates broken agents.
// - Judge prompts (from llm_judge graders) get PASS if the agent's message
//   contains "solved", else FAIL.
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

const argv = process.argv.slice(2);
const format = argv[0] === 'exec' ? 'codex' : 'claude';
const prompt = format === 'codex' ? argv[argv.length - 1] : argv[argv.indexOf('-p') + 1];
const env = process.env;

// Small deterministic RNG (mulberry32) so dry runs are reproducible.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(Number(env.SKILL_AB_FAKE_SEED || Date.now()));

function hasSkill() {
  const cwd = process.cwd();
  const dirs = ['.claude/skills', '.agents/skills'];
  for (const d of dirs) {
    const p = path.join(cwd, d);
    if (fs.existsSync(p) && fs.readdirSync(p).some((n) => fs.existsSync(path.join(p, n, 'SKILL.md')))) return true;
  }
  return ['CLAUDE.md', 'AGENTS.md'].some((f) => fs.existsSync(path.join(cwd, f)));
}

function emit({ text, isError = false, tokens }) {
  if (format === 'claude') {
    const input = Math.round(tokens * 0.08);
    const output = Math.round(tokens * 0.04);
    const cacheRead = tokens - input - output;
    const cost = +(input * 3e-6 + output * 15e-6 + cacheRead * 0.3e-6).toFixed(6);
    // Same field names as a real `claude -p --output-format json` result.
    process.stdout.write(
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: isError,
        duration_ms: 1000,
        duration_api_ms: 900,
        num_turns: 3,
        result: text,
        session_id: '00000000-0000-4000-8000-000000000000',
        total_cost_usd: cost,
        usage: { input_tokens: input, cache_creation_input_tokens: 0, cache_read_input_tokens: cacheRead, output_tokens: output },
        modelUsage: { 'fake-model': { inputTokens: input, outputTokens: output, cacheReadInputTokens: cacheRead, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: cost, contextWindow: 200000, maxOutputTokens: 32000 } },
        permission_denials: [],
      }) + '\n',
    );
  } else {
    const lines = [
      { type: 'thread.started', thread_id: '00000000-0000-4000-8000-000000000000' },
      { type: 'turn.started' },
      { type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text } },
      isError ? { type: 'turn.failed', error: { message: text } } : { type: 'turn.completed', usage: { input_tokens: Math.round(tokens * 0.95), cached_input_tokens: Math.round(tokens * 0.8), output_tokens: Math.round(tokens * 0.05), reasoning_output_tokens: 0 } },
    ];
    process.stdout.write(lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  }
}

const mode = env.SKILL_AB_FAKE_MODE || '';
if (mode === 'crash') {
  process.stderr.write('fake agent crashed\n');
  process.exit(3);
}
if (mode === 'garbage') {
  process.stdout.write('this is not json\n');
  process.exit(0);
}
if (mode === 'hang') {
  setInterval(() => {}, 1000);
} else if (prompt && prompt.startsWith('skill-ab judge')) {
  const m = prompt.match(/Agent's final message:\n<<<\n([\s\S]*?)\n>>>/);
  const pass = m && /solved/i.test(m[1]);
  emit({ text: pass ? 'PASS - the answer says it was solved.' : 'FAIL - no sign it was solved.', tokens: 800 });
} else if (mode === 'error') {
  emit({ text: 'Authentication error', isError: true, tokens: 0 });
} else {
  const withSkill = hasSkill();
  const p = Number(withSkill ? env.SKILL_AB_FAKE_P_WITH ?? 0.85 : env.SKILL_AB_FAKE_P_WITHOUT ?? 0.45);
  const success = rand() < p;
  // Simulated cost: the skill adds a little context but saves exploration.
  const base = withSkill ? 9500 : 12500;
  const tokens = Math.round(base * (0.8 + rand() * 0.4));
  let text = 'I could not finish this task.';
  if (success) {
    text = 'Done, solved.';
    if (env.SKILL_AB_FAKE_SOLVE) {
      try {
        const out = execSync(env.SKILL_AB_FAKE_SOLVE, { cwd: process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        text = out ? `${out}\nsolved` : text;
      } catch (err) {
        text = `solve command failed: ${err.message}`;
      }
    }
  }
  const delay = Math.round(20 + rand() * 60);
  setTimeout(() => emit({ text, tokens }), delay);
}
