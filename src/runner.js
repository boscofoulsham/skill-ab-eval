// Run every task N times in each arm, in throwaway copies of its fixture.
//   Arm A: the fixture as-is (no skill).
//   Arm B: the fixture plus the skill installed where the agent looks for it.
// Arms are interleaved in a seeded random order so slow drift (rate limits,
// model updates, caching) doesn't land on one arm only.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENTS } from './agents.js';
import { copyFixture, fingerprint, makeTempRoot, removeDir } from './fixture.js';
import { installSkill } from './skill.js';
import { runGrader } from './graders.js';
import { runProcess } from './proc.js';
import { compareArms, median, mean } from './stats.js';

export const FAKE_AGENT = fileURLToPath(new URL('./fake-agent.js', import.meta.url));

export function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function buildSchedule(tasks, n, seed) {
  const rand = seededRandom(seed);
  const jobs = [];
  for (let rep = 0; rep < n; rep++) {
    for (const task of tasks) {
      const arms = rand() < 0.5 ? ['A', 'B'] : ['B', 'A'];
      for (const arm of arms) jobs.push({ task, arm, rep, jobSeed: Math.floor(rand() * 2 ** 31) });
    }
  }
  return jobs;
}

function agentCommand({ agent, dryRun, agentBin }) {
  if (dryRun) return { cmd: process.execPath, pre: [FAKE_AGENT] };
  return { cmd: agentBin || AGENTS[agent].bin, pre: [] };
}

export async function runExperiment(opts) {
  const { config, skill, agent, n, dryRun = false, agentBin = null, concurrency = 1, seed = 1, keepWorkdirs = false, onProgress = () => {}, env = process.env } = opts;
  const adapter = AGENTS[agent];
  if (!adapter) throw new Error(`unknown agent "${agent}" (use claude or codex)`);
  const { cmd, pre } = agentCommand({ agent, dryRun, agentBin });
  const extraArgs = config.agentArgs[agent] || [];

  const fixtures = [...new Set(config.tasks.map((t) => t.fixture).filter(Boolean))];
  const before = new Map(fixtures.map((f) => [f, fingerprint(f)]));
  const tempRoot = makeTempRoot();
  const jobs = buildSchedule(config.tasks, n, seed);
  const runs = new Array(jobs.length);
  const warnings = [];
  let done = 0;
  let judgeCount = 0;

  const judge = async (prompt, timeoutSec) => {
    // The judge runs in its own empty folder so the skill under test can't
    // influence grading.
    const dir = path.join(tempRoot, `judge-${++judgeCount}`);
    fs.mkdirSync(dir);
    const r = await runProcess({
      cmd,
      args: [...pre, ...adapter.buildArgs({ prompt, judge: true })],
      cwd: dir,
      env: dryRun ? { ...env, SKILL_AB_FAKE_MODE: '' } : env,
      timeoutMs: timeoutSec * 1000,
    });
    if (!keepWorkdirs) removeDir(dir);
    if (r.spawnError) return { error: r.spawnError };
    if (r.timedOut) return { error: `judge timed out after ${timeoutSec}s` };
    return adapter.parse(r.stdout);
  };

  const runOne = async (job, index) => {
    const { task, arm, rep } = job;
    const jobDir = path.join(tempRoot, task.id, `${arm}-${rep + 1}`);
    const workdir = path.join(jobDir, 'work');
    fs.mkdirSync(jobDir, { recursive: true });
    const record = { task: task.id, arm, rep: rep + 1, status: 'error', timedOut: false, exitCode: null, wallMs: null, tokens: null, costUsd: null, turns: null, graders: [], error: null };
    try {
      if (task.fixture) {
        const { skipped } = copyFixture(task.fixture, workdir);
        if (skipped.length) warnings.push(`${task.id}: skipped symlinks pointing outside the fixture: ${skipped.join(', ')}`);
      } else {
        fs.mkdirSync(workdir);
      }
      if (arm === 'B') record.installed = installSkill(skill, workdir, agent);
      const runEnv = { ...env };
      if (dryRun) {
        runEnv.SKILL_AB_FAKE_SEED = String(job.jobSeed);
        if (task.dryRun && task.dryRun.solve) runEnv.SKILL_AB_FAKE_SOLVE = task.dryRun.solve;
        else delete runEnv.SKILL_AB_FAKE_SOLVE;
      }
      const r = await runProcess({
        cmd,
        args: [...pre, ...adapter.buildArgs({ prompt: task.prompt, extraArgs })],
        cwd: workdir,
        env: runEnv,
        timeoutMs: task.timeout * 1000,
      });
      record.exitCode = r.code;
      record.wallMs = r.wallMs;
      record.timedOut = r.timedOut;
      if (r.spawnError) {
        record.error = r.spawnError;
        return record;
      }
      let parsed;
      if (r.timedOut) {
        // A timeout is the agent not finishing: graders still decide, usually a fail.
        parsed = adapter.parse(r.stdout);
        if (parsed.error) parsed = { finalText: '', tokens: null, costUsd: null, turns: null };
      } else {
        parsed = adapter.parse(r.stdout);
      }
      record.tokens = parsed.tokens || null;
      record.costUsd = parsed.costUsd ?? null;
      record.turns = parsed.turns ?? null;
      record.stopReason = parsed.stopReason || null;
      if (parsed.error) {
        const tail = (r.stderr || '').trim().split(/\r?\n/).slice(-2).join(' | ');
        record.error = `${parsed.error}${tail ? ` (stderr: ${tail.slice(0, 200)})` : ''}`;
        return record;
      }
      record.finalText = (parsed.finalText || '').slice(0, 2000);
      const ctx = { workdir, finalText: parsed.finalText || '', env: runEnv, judge };
      let allPass = true;
      for (const g of task.graders) {
        const res = await runGrader(g, ctx);
        record.graders.push(res);
        if (res.error) {
          record.error = `grader ${g.type}: ${res.detail}`;
          return record;
        }
        if (!res.pass) allPass = false;
      }
      record.status = allPass ? 'pass' : 'fail';
      return record;
    } catch (err) {
      record.error = err.message;
      return record;
    } finally {
      if (keepWorkdirs) record.workdir = workdir;
      else removeDir(jobDir);
      runs[index] = record;
      done++;
      onProgress({ done, total: jobs.length, record });
    }
  };

  // Simple worker pool.
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, jobs.length)) }, async () => {
    while (next < jobs.length) {
      const i = next++;
      await runOne(jobs[i], i);
    }
  });
  try {
    await Promise.all(workers);
  } finally {
    if (!keepWorkdirs) removeDir(tempRoot);
  }

  // Safety check: the originals must be byte-for-byte unchanged.
  const changed = fixtures.filter((f) => fingerprint(f) !== before.get(f));
  if (changed.length) throw new Error(`fixture changed during the run (this is a bug, please report it): ${changed.join(', ')}`);

  return {
    tool: 'skill-ab',
    created_at: new Date().toISOString(),
    dry_run: dryRun,
    agent,
    skill: { path: skill.path, kind: skill.kind, names: skill.names },
    n,
    seed,
    tasks: config.tasks.map((t) => ({ id: t.id, graders: t.graders.map((g) => g.type) })),
    keptWorkdirs: keepWorkdirs ? tempRoot : null,
    warnings,
    runs,
    summary: summarize(runs, config.tasks.map((t) => t.id)),
  };
}

function armSummary(rs) {
  const graded = rs.filter((r) => r.status !== 'error');
  const tokens = graded.map((r) => (r.tokens ? r.tokens.total : null)).filter((x) => x !== null);
  const costs = graded.map((r) => r.costUsd).filter((x) => typeof x === 'number');
  return {
    runs: rs.length,
    errors: rs.length - graded.length,
    graded: graded.length,
    passes: graded.filter((r) => r.status === 'pass').length,
    timeouts: rs.filter((r) => r.timedOut).length,
    tokensMedian: median(tokens),
    tokensReported: tokens.length,
    costMeanUsd: mean(costs),
    costTotalUsd: costs.length ? costs.reduce((s, x) => s + x, 0) : null,
    wallMedianMs: median(graded.map((r) => r.wallMs)),
  };
}

export function summarize(runs, taskIds) {
  const A = armSummary(runs.filter((r) => r.arm === 'A'));
  const B = armSummary(runs.filter((r) => r.arm === 'B'));
  const comparison = compareArms({ passA: A.passes, nA: A.graded, passB: B.passes, nB: B.graded });
  const tokensChange = A.tokensMedian && B.tokensMedian ? (B.tokensMedian - A.tokensMedian) / A.tokensMedian : null;
  const perTask = taskIds.map((id) => {
    const a = armSummary(runs.filter((r) => r.task === id && r.arm === 'A'));
    const b = armSummary(runs.filter((r) => r.task === id && r.arm === 'B'));
    return { task: id, A: a, B: b };
  });
  return { A, B, comparison, tokensChange, perTask };
}
