// Run every task N times in each arm, in throwaway copies of its fixture.
//   Arm A: the fixture as-is (no skill).
//   Arm B: the fixture plus the skill installed where the agent looks for it.
// Runs go in batches of `concurrency` jobs. Every batch is a single arm, so
// an arm A agent never runs next to a live arm B copy it could peek into.
// Batch order is seeded-random so slow drift (rate limits, model updates,
// caching) doesn't land on one arm only.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENTS } from './agents.js';
import { copyFixture, fingerprint, makeTempRoot, removeDir, keepTempDir } from './fixture.js';
import { installSkill, uninstallSkill, preflightContamination } from './skill.js';
import { runGrader } from './graders.js';
import { runProcess } from './proc.js';
import { compareWithErrors, median, mean } from './stats.js';

export const FAKE_AGENT = fileURLToPath(new URL('./fake-agent.js', import.meta.url));

export class PreflightError extends Error {}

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

// Returns a flat list of jobs, each with a `batch` number. Jobs in the same
// batch run at the same time and are always the same arm.
export function buildSchedule(tasks, n, seed, concurrency = 1) {
  const rand = seededRandom(seed);
  const c = Math.max(1, concurrency);
  const perArm = { A: [], B: [] };
  for (let rep = 0; rep < n; rep++) {
    for (const task of tasks) {
      for (const arm of ['A', 'B']) perArm[arm].push({ task, arm, rep, jobSeed: Math.floor(rand() * 2 ** 31) });
    }
  }
  const chunks = (list) => Array.from({ length: Math.ceil(list.length / c) }, (_, i) => list.slice(i * c, i * c + c));
  const ca = chunks(perArm.A);
  const cb = chunks(perArm.B);
  const jobs = [];
  let batch = 0;
  for (let i = 0; i < Math.max(ca.length, cb.length); i++) {
    const order = rand() < 0.5 ? [ca[i], cb[i]] : [cb[i], ca[i]];
    for (const chunk of order) {
      if (!chunk) continue;
      for (const job of chunk) jobs.push({ ...job, batch });
      batch++;
    }
  }
  return jobs;
}

function onPath(name, env = process.env) {
  const exts = process.platform === 'win32' ? (env.PATHEXT || '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of (env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      try {
        fs.accessSync(path.join(dir, name + ext), fs.constants.X_OK);
        return true;
      } catch {
        /* keep looking */
      }
    }
  }
  return false;
}

function agentCommand({ agent, dryRun, agentBin }) {
  if (dryRun) return { cmd: process.execPath, pre: [FAKE_AGENT] };
  return { cmd: agentBin || AGENTS[agent].bin, pre: [] };
}

// Checks that would otherwise waste every run: missing agent CLI, or a
// fixture that already contains the skill (arm A would not be skill-free).
export function preflight({ config, skill, agent, dryRun, agentBin, env = process.env }) {
  if (!dryRun) {
    if (agentBin) {
      if (!fs.existsSync(agentBin)) throw new PreflightError(`--agent-bin not found: ${agentBin}`);
    } else if (!onPath(AGENTS[agent].bin, env)) {
      throw new PreflightError(`\`${AGENTS[agent].bin}\` is not on your PATH. Install it, pass --agent-bin <path>, or try --dry-run.`);
    }
  }
  const problems = [];
  for (const fixture of new Set(config.tasks.map((t) => t.fixture).filter(Boolean))) {
    for (const p of preflightContamination(skill, fixture)) problems.push(`${path.relative(process.cwd(), fixture) || fixture}: ${p}`);
  }
  if (problems.length) {
    throw new PreflightError(
      `the fixture already contains the skill under test, so arm A would not be "without the skill":\n  ${problems.join('\n  ')}\n` +
        'Remove it from the fixture (or point the task at a copy without it) and run again. No agent runs were started.',
    );
  }
}

// What the dry-run fake agent should look for to decide "skill present".
function fakeSkillMarker(skill) {
  if (skill.kind === 'instructions') {
    return `text:${fs.readFileSync(skill.path, 'utf8').replace(/\s+/g, ' ').trim().slice(0, 80)}`;
  }
  return `names:${skill.names.join(',')}`;
}

export async function runExperiment(opts) {
  const { config, skill, agent, n, dryRun = false, agentBin = null, concurrency = 1, seed = 1, keepWorkdirs = false, onProgress = () => {}, env = process.env } = opts;
  const adapter = AGENTS[agent];
  if (!adapter) throw new PreflightError(`unknown agent "${agent}" (use claude or codex)`);
  preflight({ config, skill, agent, dryRun, agentBin, env });
  const { cmd, pre } = agentCommand({ agent, dryRun, agentBin });
  const extraArgs = config.agentArgs[agent] || [];

  const fixtures = [...new Set(config.tasks.map((t) => t.fixture).filter(Boolean))];
  const before = new Map(fixtures.map((f) => [f, fingerprint(f)]));
  const jobs = buildSchedule(config.tasks, n, seed, concurrency);
  const runs = new Array(jobs.length);
  const warnings = new Set();
  const kept = [];
  let done = 0;

  const judge = async (prompt, timeoutSec) => {
    // The judge runs in its own empty temp folder so the skill under test
    // can't influence grading.
    const dir = makeTempRoot('skill-ab-judge-');
    try {
      const r = await runProcess({
        cmd,
        args: [...pre, ...adapter.buildArgs({ prompt, judge: true })],
        cwd: dir,
        env: dryRun ? { ...env, SKILL_AB_FAKE_MODE: '' } : env,
        timeoutMs: timeoutSec * 1000,
      });
      if (r.spawnError) return { error: r.spawnError };
      if (r.timedOut) return { error: `judge timed out after ${timeoutSec}s` };
      return adapter.parse(r.stdout);
    } finally {
      removeDir(dir);
    }
  };

  const runOne = async (job, index) => {
    const { task, arm, rep } = job;
    // A separate, randomly named temp folder for every run: nothing to find
    // by walking up from one run's folder to another's.
    const jobRoot = makeTempRoot();
    const workdir = path.join(jobRoot, 'work');
    const record = { task: task.id, arm, rep: rep + 1, status: 'error', timedOut: false, exitCode: null, wallMs: null, tokens: null, costUsd: null, turns: null, graders: [], error: null };
    try {
      if (task.fixture) {
        const { skipped } = copyFixture(task.fixture, workdir);
        if (skipped.length) warnings.add(`${task.id}: skipped symlinks pointing outside the fixture: ${skipped.join(', ')}`);
      } else {
        fs.mkdirSync(workdir);
      }
      let installed = null;
      if (arm === 'B') {
        installed = installSkill(skill, workdir, agent);
        record.installed = installed.written;
        if (installed.skipped.length) warnings.add(`skill: skipped symlinks pointing outside the skill folder: ${installed.skipped.join(', ')}`);
      }
      const runEnv = { ...env };
      if (dryRun) {
        runEnv.SKILL_AB_FAKE_SEED = String(job.jobSeed);
        runEnv.SKILL_AB_FAKE_SKILL = fakeSkillMarker(skill);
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
      // Graders must see the same tree in both arms: take the skill back out.
      if (installed) uninstallSkill(installed.undo);
      record.exitCode = r.code;
      record.wallMs = r.wallMs;
      record.timedOut = r.timedOut;
      if (r.spawnError) {
        record.error = r.spawnError;
        return record;
      }
      let parsed = adapter.parse(r.stdout);
      if (r.timedOut && parsed.error) {
        // A timeout is the agent not finishing. Graders still look at what it
        // left behind; usually that's a fail.
        parsed = { finalText: '', tokens: null, costUsd: null, turns: null };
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
      if (keepWorkdirs) {
        keepTempDir(jobRoot);
        kept.push(jobRoot);
        record.workdir = workdir;
      } else {
        removeDir(jobRoot);
      }
      runs[index] = record;
      done++;
      onProgress({ done, total: jobs.length, record });
    }
  };

  // Run batch by batch; jobs inside a batch run at the same time.
  const batches = new Map();
  jobs.forEach((job, i) => {
    if (!batches.has(job.batch)) batches.set(job.batch, []);
    batches.get(job.batch).push([job, i]);
  });
  for (const batch of batches.values()) {
    await Promise.all(batch.map(([job, i]) => runOne(job, i)));
  }

  // Safety check: the originals must be byte-for-byte unchanged. If not,
  // keep the results (tokens were spent) but flag them loudly.
  const changed = fixtures.filter((f) => fingerprint(f) !== before.get(f));

  return {
    tool: 'skill-ab',
    created_at: new Date().toISOString(),
    dry_run: dryRun,
    agent,
    skill: { path: skill.path, kind: skill.kind, names: skill.names },
    n,
    seed,
    tasks: config.tasks.map((t) => ({ id: t.id, graders: t.graders.map((g) => g.type) })),
    keptWorkdirs: keepWorkdirs ? kept : null,
    fixture_changed: changed,
    warnings: [...warnings],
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
  const comparison = compareWithErrors(A, B);
  const tokensChange = A.tokensMedian && B.tokensMedian ? (B.tokensMedian - A.tokensMedian) / A.tokensMedian : null;
  const perTask = taskIds.map((id) => {
    const a = armSummary(runs.filter((r) => r.task === id && r.arm === 'A'));
    const b = armSummary(runs.filter((r) => r.task === id && r.arm === 'B'));
    return { task: id, A: a, B: b };
  });
  return { A, B, comparison, tokensChange, perTask };
}
