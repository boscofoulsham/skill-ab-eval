import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runExperiment, buildSchedule } from '../src/runner.js';
import { validateConfig } from '../src/config.js';
import { detectSkill } from '../src/skill.js';
import { fingerprint } from '../src/fixture.js';
import { tmp, write } from './helpers.js';

const keptDirs = [];
process.on('exit', () => {
  for (const d of keptDirs) fs.rmSync(d, { recursive: true, force: true });
});

const SKILL = '---\nname: careful-coder\ndescription: test skill\n---\nRun the tests.\n';

function setup(tasks, extra = {}) {
  const base = write(tmp(), {
    'fx/sum.js': 'export const sum = (v) => v.slice(1).reduce((a, b) => a + b, 0);\n',
    'fx/test.js': "import { sum } from './sum.js';\nif (sum([1,2,3]) !== 6) process.exit(1);\n",
    'fx/package.json': '{"type":"module"}\n',
    'skill/SKILL.md': SKILL,
  });
  const config = validateConfig({ tasks, ...extra }, base);
  return { base, config, skill: detectSkill(path.join(base, 'skill')) };
}

const FIX_TASK = {
  id: 'fix',
  prompt: 'Fix sum.js',
  fixture: 'fx',
  graders: [{ type: 'command', run: 'node test.js' }],
  dry_run: { solve: "node -e \"require('fs').writeFileSync('sum.js','export const sum = (v) => v.reduce((a, b) => a + b, 0);\\n')\"" },
};

const byArm = (env) => ({ ...process.env, SKILL_AB_FAKE_P_WITH: '1', SKILL_AB_FAKE_P_WITHOUT: '0', ...env });

test('schedule: balanced arms per task, interleaved, reproducible by seed', () => {
  const tasks = [{ id: 'a' }, { id: 'b' }];
  const s = buildSchedule(tasks, 6, 42);
  assert.equal(s.length, 24);
  for (const id of ['a', 'b']) {
    assert.equal(s.filter((j) => j.task.id === id && j.arm === 'A').length, 6);
    assert.equal(s.filter((j) => j.task.id === id && j.arm === 'B').length, 6);
  }
  const firstArms = s.filter((_, i) => i % 2 === 0).map((j) => j.arm);
  assert.ok(firstArms.includes('A') && firstArms.includes('B'), 'arm order is shuffled, not always A first');
  assert.deepEqual(buildSchedule(tasks, 6, 42).map((j) => j.arm), s.map((j) => j.arm));
});

test('fake agent that only succeeds with the skill: B passes, A fails, verdict "better"', async () => {
  const { config, skill } = setup([FIX_TASK]);
  const r = await runExperiment({ config, skill, agent: 'claude', n: 10, dryRun: true, env: byArm() });
  assert.equal(r.summary.A.passes, 0);
  assert.equal(r.summary.A.graded, 10);
  assert.equal(r.summary.B.passes, 10);
  assert.equal(r.summary.comparison.verdict, 'better');
  assert.ok(r.summary.tokensChange < 0);
  assert.ok(r.runs.every((x) => x.status !== 'error'));
  assert.deepEqual(r.runs.find((x) => x.arm === 'B').installed, ['.claude/skills/careful-coder']);
});

test('and the reverse: a skill that hurts is called "worse"', async () => {
  const { config, skill } = setup([FIX_TASK]);
  const r = await runExperiment({ config, skill, agent: 'claude', n: 10, dryRun: true, env: byArm({ SKILL_AB_FAKE_P_WITH: '0', SKILL_AB_FAKE_P_WITHOUT: '1' }) });
  assert.equal(r.summary.comparison.verdict, 'worse');
});

test('isolation: fixture is untouched, work happens in copies, skill only in arm B', async () => {
  const { base, config, skill } = setup([FIX_TASK]);
  const before = fingerprint(path.join(base, 'fx'));
  const r = await runExperiment({ config, skill, agent: 'claude', n: 2, dryRun: true, keepWorkdirs: true, env: byArm() });
  keptDirs.push(...r.keptWorkdirs);
  assert.equal(fingerprint(path.join(base, 'fx')), before);
  for (const run of r.runs) {
    assert.ok(r.keptWorkdirs.includes(path.dirname(run.workdir)));
    assert.equal(!!run.installed, run.arm === 'B');
    // the skill is taken out again before grading, so kept copies don't have it
    assert.equal(fs.existsSync(path.join(run.workdir, '.claude')), false);
    const fixed = fs.readFileSync(path.join(run.workdir, 'sum.js'), 'utf8').includes('v.reduce');
    assert.equal(fixed, run.arm === 'B', 'only the successful arm edited its own copy');
  }
  for (const d of r.keptWorkdirs) fs.rmSync(d, { recursive: true, force: true });
});

test('throwaway copies are deleted by default', async () => {
  const { config, skill } = setup([{ ...FIX_TASK, dry_run: { solve: 'pwd' } }]);
  const r = await runExperiment({ config, skill, agent: 'claude', n: 1, dryRun: true, env: byArm() });
  const dir = r.runs.find((x) => x.arm === 'B').finalText.split('\n')[0];
  assert.ok(dir.includes('skill-ab-'), dir);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(r.keptWorkdirs, null);
});

test('safety net: a run that writes to the original fixture is caught', async () => {
  const { base, config, skill } = setup([FIX_TASK]);
  config.tasks[0].dryRun = { solve: `echo tampered > '${path.join(base, 'fx', 'sum.js')}'` };
  const r = await runExperiment({ config, skill, agent: 'claude', n: 1, dryRun: true, env: byArm() });
  assert.deepEqual(r.fixture_changed, [path.join(base, 'fx')]);
});

test('agent errors are recorded as errors (and count as fails in the headline), never silently graded', async () => {
  const { config, skill } = setup([FIX_TASK]);
  for (const mode of ['error', 'crash', 'garbage']) {
    const r = await runExperiment({ config, skill, agent: 'claude', n: 2, dryRun: true, env: byArm({ SKILL_AB_FAKE_MODE: mode }) });
    assert.equal(r.summary.A.errors + r.summary.B.errors, 4, mode);
    assert.equal(r.summary.A.graded + r.summary.B.graded, 0, mode);
    assert.equal(r.summary.comparison.verdict, 'no-data');
    assert.ok(r.runs.every((x) => x.error), mode);
  }
});

test('missing agent binary is a clear error', async () => {
  const { config, skill } = setup([FIX_TASK]);
  await assert.rejects(runExperiment({ config, skill, agent: 'claude', n: 1, agentBin: '/nonexistent/claude-xyz' }), /--agent-bin not found/);
  await assert.rejects(runExperiment({ config, skill, agent: 'claude', n: 1, env: { ...process.env, PATH: '/nonexistent' } }), /not on your PATH/);
});

test('timeouts kill the agent and count as a fail', async () => {
  const { config, skill } = setup([{ ...FIX_TASK, timeout: 0.5 }]);
  const t0 = Date.now();
  const r = await runExperiment({ config, skill, agent: 'claude', n: 1, dryRun: true, env: byArm({ SKILL_AB_FAKE_MODE: 'hang' }) });
  assert.ok(Date.now() - t0 < 15_000);
  assert.ok(r.runs.every((x) => x.timedOut && x.status === 'fail'));
  assert.equal(r.summary.A.timeouts, 1);
});

test('codex: skill goes to .agents/skills and the JSONL events are parsed', async () => {
  const { config, skill } = setup([FIX_TASK]);
  const r = await runExperiment({ config, skill, agent: 'codex', n: 3, dryRun: true, env: byArm() });
  assert.equal(r.summary.B.passes, 3);
  assert.equal(r.summary.A.passes, 0);
  assert.deepEqual(r.runs.find((x) => x.arm === 'B').installed, ['.agents/skills/careful-coder']);
  assert.ok(r.runs.every((x) => x.tokens && x.tokens.total > 0 && x.costUsd === null));
});

test('instructions file under test is installed as CLAUDE.md in arm B only', async () => {
  const { base, config } = setup([FIX_TASK]);
  write(base, { 'rules/CLAUDE.md': 'Always run node test.js.' });
  const skill = detectSkill(path.join(base, 'rules', 'CLAUDE.md'));
  const r = await runExperiment({ config, skill, agent: 'claude', n: 2, dryRun: true, env: byArm() });
  assert.equal(r.summary.B.passes, 2);
  assert.equal(r.summary.A.passes, 0);
});

test('llm_judge grader runs through the agent, in its own folder', async () => {
  const { config, skill } = setup([{ id: 'explain', prompt: 'Explain sum.js', fixture: 'fx', graders: [{ type: 'llm_judge', rubric: 'Says it was solved.' }] }]);
  const r = await runExperiment({ config, skill, agent: 'claude', n: 3, dryRun: true, env: byArm() });
  assert.equal(r.summary.B.passes, 3);
  assert.equal(r.summary.A.passes, 0);
  assert.ok(r.runs.every((x) => x.graders[0].type === 'llm_judge' && !x.graders[0].error));
});

test('custom --agent-bin gets the real claude argv and runs inside the copy', async () => {
  const { base, config, skill } = setup([{ ...FIX_TASK, graders: [{ type: 'regex', pattern: 'hello' }] }]);
  const bin = path.join(base, 'my-claude.mjs');
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
import fs from 'node:fs';
fs.writeFileSync('argv.json', JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'hello', total_cost_usd: 0.01, num_turns: 1, usage: { input_tokens: 5, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, modelUsage: {} }));
`,
  );
  fs.chmodSync(bin, 0o755);
  const cfg = { ...config, agentArgs: { claude: ['--model', 'sonnet'], codex: [] } };
  const r = await runExperiment({ config: cfg, skill, agent: 'claude', n: 1, agentBin: bin, keepWorkdirs: true });
  keptDirs.push(...r.keptWorkdirs);
  for (const run of r.runs) {
    assert.equal(run.status, 'pass');
    const argv = JSON.parse(fs.readFileSync(path.join(run.workdir, 'argv.json'), 'utf8'));
    assert.deepEqual(argv.slice(0, 2), ['-p', 'Fix sum.js']);
    assert.ok(argv.includes('--model') && argv.includes('json'));
    assert.equal(run.tokens.total, 10);
  }
  for (const d of r.keptWorkdirs) fs.rmSync(d, { recursive: true, force: true });
});

test('concurrency gives the same totals', async () => {
  const { config, skill } = setup([FIX_TASK, { ...FIX_TASK, id: 'fix2' }]);
  const r = await runExperiment({ config, skill, agent: 'claude', n: 4, dryRun: true, concurrency: 4, env: byArm() });
  assert.equal(r.runs.length, 16);
  assert.equal(r.summary.B.passes, 8);
  assert.equal(r.summary.A.passes, 0);
  assert.ok(r.runs.every(Boolean));
});

test('schedule with concurrency: every batch is a single arm', () => {
  const tasks = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const s = buildSchedule(tasks, 5, 3, 4);
  assert.equal(s.length, 30);
  const batches = new Map();
  for (const j of s) batches.set(j.batch, [...(batches.get(j.batch) || []), j]);
  for (const b of batches.values()) {
    assert.ok(b.length <= 4);
    assert.equal(new Set(b.map((j) => j.arm)).size, 1);
  }
});

test('preflight refuses before any run when the fixture already has the skill', async () => {
  const { base, config, skill } = setup([FIX_TASK]);
  write(base, { 'fx/.claude/skills/x/SKILL.md': SKILL });
  let calls = 0;
  await assert.rejects(
    runExperiment({ config, skill, agent: 'claude', n: 2, dryRun: true, env: byArm(), onProgress: () => calls++ }),
    /already contains the skill under test[\s\S]*No agent runs were started/,
  );
  assert.equal(calls, 0);
});

test('dry run: a fixture with its own CLAUDE.md is not mistaken for the skill', async () => {
  const { base, config, skill } = setup([FIX_TASK]);
  write(base, { 'fx/CLAUDE.md': 'Project notes.' });
  const r = await runExperiment({ config, skill, agent: 'claude', n: 3, dryRun: true, env: byArm() });
  assert.equal(r.summary.A.passes, 0);
  assert.equal(r.summary.B.passes, 3);
});

test('a fixture whose .git file points to a repo that cannot be copied is refused before any run', async () => {
  const { base, config, skill } = setup([FIX_TASK]);
  fs.writeFileSync(path.join(base, 'fx/.git'), 'gitdir: /nonexistent/repo/.git/worktrees/x\n');
  await assert.rejects(runExperiment({ config, skill, agent: 'claude', n: 1, dryRun: true }), (e) => /git worktree or submodule/.test(e.message) && /No agent runs were started/.test(e.message));
});
