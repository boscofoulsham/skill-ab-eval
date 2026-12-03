// Run every task N times in each arm, in throwaway copies of its fixture.
//   Arm A: the fixture as-is (no skill).
//   Arm B: the fixture plus the skill installed where the agent looks for it.
// Runs go in batches of up to `concurrency` jobs. Every batch is a single arm,
// so an arm A agent never runs next to a live arm B copy it could peek into.
// Batches come in A/B pairs in ABBA order (AB BA AB BA ..., seeded random
// start), and the batch size is capped so there are at least MIN_BATCH_PAIRS
// pairs: drift over time (rate limits, model updates, a cold cache) then hits
// both arms about equally instead of landing on one.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENTS } from './agents.js';
import { copyFixture, fingerprint, makeTempRoot, removeDir, keepTempDir, outsideGitPointers, detachGitCopy, GitCopyError, withoutRepoGitEnv } from './fixture.js';
import { installSkill, uninstallSkill, preflightContamination, findNearCopies, codexInstructionWarnings } from './skill.js';
import { runGrader } from './graders.js';
import { runProcess } from './proc.js';
import { compareWithErrors, median, mean, MIN_BATCH_PAIRS } from './stats.js';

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

// Batch size actually used: the requested concurrency, capped so that each
// arm is split into at least MIN_BATCH_PAIRS batches whenever it has that
// many runs. (With one big batch per arm, arm and time would be the same
// thing.) With fewer runs per arm, MIN_BATCH_PAIRS pairs can't be reached at
// any concurrency and the result can't get a better/worse verdict anyway
// (see compareWithErrors), so the requested concurrency is used as given.
export function effectiveConcurrency(runsPerArm, concurrency = 1) {
  const c = Math.max(1, concurrency);
  if (runsPerArm < MIN_BATCH_PAIRS) return c;
  return Math.max(1, Math.min(c, Math.floor(runsPerArm / MIN_BATCH_PAIRS)));
}

// Returns a flat list of jobs, each with a `batch` number. Jobs in the same
// batch run at the same time and are always the same arm. Batches 2k and
// 2k+1 hold the same task/rep jobs, one per arm; pair k runs A then B when
// (k + start) is even, else B then A, i.e. ABBA counterbalancing.
export function buildSchedule(tasks, n, seed, concurrency = 1) {
  const rand = seededRandom(seed);
  const c = effectiveConcurrency(tasks.length * n, Math.max(1, concurrency));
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
  const start = rand() < 0.5 ? 0 : 1;
  for (let i = 0; i < Math.max(ca.length, cb.length); i++) {
    const order = (i + start) % 2 === 0 ? [ca[i], cb[i]] : [cb[i], ca[i]];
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
// Returns warnings for things that look wrong but aren't certain.
export function preflight({ config, skill, agent, dryRun, agentBin, env = process.env }) {
  if (!dryRun) {
    if (agentBin) {
      if (!fs.existsSync(agentBin)) throw new PreflightError(`--agent-bin not found: ${agentBin}`);
    } else if (!onPath(AGENTS[agent].bin, env)) {
      throw new PreflightError(`\`${AGENTS[agent].bin}\` is not on your PATH. Install it, pass --agent-bin <path>, or try --dry-run.`);
    }
  }
  const problems = [];
  const warnings = [];
  const home = env.HOME || undefined;
  for (const fixture of new Set(config.tasks.map((t) => t.fixture).filter(Boolean))) {
    const label = path.relative(process.cwd(), fixture) || fixture;
    for (const p of preflightContamination(skill, fixture, home)) problems.push(`${label}: ${p}`);
    for (const w of findNearCopies(skill, fixture)) warnings.push(`${label}: ${w}`);
    for (const w of codexInstructionWarnings(skill, fixture, agent)) warnings.push(`${label}: ${w}`);
    // A git worktree or submodule as the fixture: each copy gets a standalone
    // repo (see detachGitCopy). Try it once now, so a failure (no git, an odd
    // repo) stops here instead of erroring every run.
    for (const g of outsideGitPointers(fixture)) {
      const rel = path.relative(fixture, g.file).split(path.sep).join('/');
      const scratch = makeTempRoot('skill-ab-gitcheck-');
      try {
        detachGitCopy(path.dirname(g.file), path.join(scratch, '.git'));
      } catch (err) {
        throw new PreflightError(`${label}: ${err instanceof GitCopyError ? err.message : String(err.message || err)} No agent runs were started.`);
      } finally {
        removeDir(scratch);
      }
      warnings.push(`${label}: ${rel} points to a repo outside the fixture (${g.gitdir}); it's a git worktree or submodule. Each run gets a standalone copy of that repo, so runs can't move your real branches or see each other's commits.`);
    }
  }
  if (problems.length) {
    throw new PreflightError(
      `the fixture already contains the skill under test, so arm A would not be "without the skill":\n  ${problems.join('\n  ')}\n` +
        'Remove it from the fixture (or point the task at a copy without it) and run again. No agent runs were started.',
    );
  }
  return warnings;
}

// Is the agent CLI logged in? Asked once before any run, so a logged-out CLI
// fails in seconds instead of erroring on every run. Uses the CLIs' own
// status commands, which don't call the model:
//   claude auth status: JSON with `loggedIn`, exit 0 if logged in, 1 if not
//     https://code.claude.com/docs/en/cli-reference ("claude auth status")
//   codex login status: "Not logged in" and exit 1 when there is no login
//     https://github.com/openai/codex/blob/main/codex-rs/cli/src/login.rs (run_login_status)
// Only a clear "not logged in" stops the run; anything else (older CLI
// without the command, odd output, timeout) lets it go ahead. Skipped with
// --agent-bin, which is also how wrappers and test stubs are plugged in.
export async function checkLogin({ agent, dryRun, agentBin, env = process.env }) {
  if (dryRun || agentBin) return;
  const bin = AGENTS[agent].bin;
  const args = agent === 'claude' ? ['auth', 'status'] : ['login', 'status'];
  const r = await runProcess({ cmd: bin, args, env, timeoutMs: 20_000 });
  if (r.spawnError || r.timedOut) return;
  let loggedOut = false;
  if (agent === 'claude') {
    try {
      loggedOut = JSON.parse(r.stdout).loggedIn === false;
    } catch {
      /* not JSON: older CLI, carry on */
    }
  } else {
    // codex exec also accepts an API key from the environment without a stored login.
    loggedOut = r.code !== 0 && /not logged in/i.test(r.stdout + r.stderr) && !env.CODEX_API_KEY && !env.OPENAI_API_KEY;
  }
  if (loggedOut) {
    const fix = agent === 'claude' ? 'Run `claude auth login` (or set ANTHROPIC_API_KEY)' : 'Run `codex login` (or set CODEX_API_KEY)';
    throw new PreflightError(`\`${bin}\` is not logged in (\`${bin} ${args.join(' ')}\` says so). ${fix}, then run again. No agent runs were started.`);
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
  const { config, skill, agent, n, dryRun = false, agentBin = null, concurrency = 1, seed = 1, keepWorkdirs = false, onProgress = () => {}, onWarning = () => {} } = opts;
  // No GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE etc. from the calling shell (git
  // sets them for hooks): with them, an agent's or grader's `git commit` in
  // its copy would land in that other repo. See withoutRepoGitEnv.
  const env = withoutRepoGitEnv(opts.env || process.env);
  const adapter = AGENTS[agent];
  if (!adapter) throw new PreflightError(`unknown agent "${agent}" (use claude or codex)`);
  const preWarnings = preflight({ config, skill, agent, dryRun, agentBin, env });
  await checkLogin({ agent, dryRun, agentBin, env });
  for (const w of preWarnings) onWarning(w);
  const { cmd, pre } = agentCommand({ agent, dryRun, agentBin });
  const extraArgs = config.agentArgs[agent] || [];

  const fixtures = [...new Set(config.tasks.map((t) => t.fixture).filter(Boolean))];
  const before = new Map(fixtures.map((f) => [f, fingerprint(f)]));
  const jobs = buildSchedule(config.tasks, n, seed, concurrency);
  const runs = new Array(jobs.length);
  const warnings = new Set(preWarnings);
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
    const record = { task: task.id, arm, rep: rep + 1, batch: job.batch, status: 'error', timedOut: false, exitCode: null, wallMs: null, tokens: null, costUsd: null, turns: null, graders: [], error: null };
    try {
      if (task.fixture) {
        const { skipped, worktreeLinksDropped } = copyFixture(task.fixture, workdir);
        // (A .git file pointing outside the fixture becomes a standalone repo
        // in the copy; preflight already said so.)
        if (skipped.length) warnings.add(`${task.id}: skipped symlinks pointing outside the fixture: ${skipped.join(', ')}`);
        if (worktreeLinksDropped.length) {
          warnings.add(
            `${task.id}: the fixture's repo has linked worktrees outside the fixture (${worktreeLinksDropped.map((w) => w.worktree).join(', ')}); ` +
              "each copy leaves them out, so git worktree commands in a run can't touch them.",
          );
        }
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
      if (installed) for (const note of uninstallSkill(installed.undo)) warnings.add(`${task.id}: ${note}`);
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
    tool: 'skill-ab-eval',
    created_at: new Date().toISOString(),
    dry_run: dryRun,
    agent,
    skill: { path: skill.path, kind: skill.kind, names: skill.names },
    n,
    seed,
    concurrency: { requested: concurrency, used: effectiveConcurrency(config.tasks.length * n, concurrency) },
    tasks: config.tasks.map((t) => ({ id: t.id, graders: t.graders.map((g) => g.type) })),
    keptWorkdirs: keepWorkdirs ? kept : null,
    fixture_changed: changed,
    warnings: [...warnings],
    runs,
    summary: summarize(runs, config.tasks.map((t) => t.id)),
  };
}

// Tokens, cost and wall time are taken over EVERY run that reported them,
// errored runs included: a skill that burns tokens and then errors ("Prompt
// is too long") must not look cheaper because its expensive runs dropped out.
// Claude's error results still carry usage and cost. Timed-out and crashed
// runs report nothing, so `tokensReported` says how many runs the median
// covers; the badge leaves tokens out unless every run in both arms reported.
function armSummary(rs) {
  const graded = rs.filter((r) => r.status !== 'error');
  const tokensOf = (list) => list.map((r) => (r.tokens && Number.isFinite(r.tokens.total) ? r.tokens.total : null)).filter((x) => x !== null);
  const tokens = tokensOf(rs);
  const costs = rs.map((r) => r.costUsd).filter((x) => typeof x === 'number' && Number.isFinite(x));
  const walls = rs.map((r) => r.wallMs).filter((x) => typeof x === 'number' && Number.isFinite(x));
  return {
    runs: rs.length,
    errors: rs.length - graded.length,
    graded: graded.length,
    passes: graded.filter((r) => r.status === 'pass').length,
    timeouts: rs.filter((r) => r.timedOut).length,
    tokensMedian: median(tokens),
    tokensReported: tokens.length,
    // Second reading, over runs that finished (not errored): see summarize.
    tokensMedianGraded: median(tokensOf(graded)),
    costMeanUsd: mean(costs),
    costTotalUsd: costs.length ? costs.reduce((s, x) => s + x, 0) : null,
    costReported: costs.length,
    wallMedianMs: median(walls),
  };
}

// How many A/B batch pairs the runs went in (from each run's `batch` number),
// or null for records without batch numbers (older results files).
export function batchPairs(runs) {
  if (!runs.length || !runs.every((r) => Number.isInteger(r.batch))) return null;
  const count = (arm) => new Set(runs.filter((r) => r.arm === arm).map((r) => r.batch)).size;
  return Math.min(count('A'), count('B'));
}

export function summarize(runs, taskIds) {
  const A = armSummary(runs.filter((r) => r.arm === 'A'));
  const B = armSummary(runs.filter((r) => r.arm === 'B'));
  const pairs = batchPairs(runs);
  const comparison = compareWithErrors(A, B, { batchPairs: pairs });
  const tokensChange = A.tokensMedian && B.tokensMedian ? (B.tokensMedian - A.tokensMedian) / A.tokensMedian : null;
  // Only a change measured on every run of both arms goes on the badge. With
  // gaps (timeouts, crashes, a CLI that doesn't report usage) the medians
  // cover different runs in each arm and can mislead.
  const tokensComplete = A.runs > 0 && B.runs > 0 && A.tokensReported === A.runs && B.tokensReported === B.runs;
  // The same two readings as the pass rate: with errored runs in either arm,
  // the change over finished runs only must point the same way. Otherwise
  // the change comes from the errors (runs that died early look cheap, runs
  // that burned tokens and then failed look expensive), and the badge leaves
  // tokens out.
  const errored = A.errors + B.errors > 0;
  const tokensChangeGraded = A.tokensMedianGraded && B.tokensMedianGraded ? (B.tokensMedianGraded - A.tokensMedianGraded) / A.tokensMedianGraded : null;
  const tokensAgree = !errored || (Number.isFinite(tokensChange) && Number.isFinite(tokensChangeGraded) && Math.sign(tokensChange) === Math.sign(tokensChangeGraded));
  const perTask = taskIds.map((id) => {
    const a = armSummary(runs.filter((r) => r.task === id && r.arm === 'A'));
    const b = armSummary(runs.filter((r) => r.task === id && r.arm === 'B'));
    return { task: id, A: a, B: b };
  });
  return { A, B, batchPairs: pairs, comparison, tokensChange, tokensChangeGraded, tokensComplete, tokensAgree, perTask };
}
