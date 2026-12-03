import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { parseArgs } from 'node:util';
import { loadConfig, ConfigError } from './config.js';
import { detectSkill, findGlobalCopies } from './skill.js';
import { runExperiment, summarize, effectiveConcurrency } from './runner.js';
import { cleanupTempDirs, keepLiveTempDirs, keptTempDirs } from './fixture.js';
import { badge, markdownReport, terminalReport } from './report.js';
import { initProject } from './init.js';
import { killAllChildren } from './proc.js';

export const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const HELP = `skill-ab-eval ${VERSION}: does this agent skill actually help?

Usage:
  skill-ab-eval init [--force]
  skill-ab-eval run --skill <path> [options]
  skill-ab-eval report <results.json>

run options:
  --skill <path>       skill folder (has SKILL.md), folder of skills, or CLAUDE.md / AGENTS.md
  --agent <name>       claude (default) or codex
  --n <number>         runs per task per arm (default 5)
  --config <file>      task file (default skill-ab.yml)
  --tasks <ids>        comma-separated task ids to run (default: all)
  --dry-run            use a fake agent: no tokens spent, simulated numbers
  --out <dir>          where to write results (default skill-ab-results/<timestamp>)
  --force              allow writing into an --out folder that already has files
  --concurrency <n>    agent runs at the same time (default 1; capped so runs go in 10+ A/B batch pairs)
  --seed <number>      seed for run order (default: random, printed so you can repeat it)
  --agent-bin <path>   path to the agent CLI if it isn't on PATH as claude/codex
  --keep-workdirs      keep the throwaway working copies for inspection
  --json               print results.json to stdout instead of the table

A full run makes 2 x n x tasks agent sessions, and real sessions cost tokens.
Try --dry-run first.`;

function out(s) {
  process.stdout.write(s + '\n');
}
function err(s) {
  process.stderr.write(s + '\n');
}

function intOpt(v, name, dflt, min = 1) {
  if (v === undefined) return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) throw new ConfigError(`--${name} must be a whole number >= ${min}`);
  return n;
}

function timestamp(d = new Date()) {
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function writeOutputs(results, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const b = badge(results);
  fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify({ ...results, badge: b }, null, 2) + '\n');
  fs.writeFileSync(path.join(outDir, 'report.md'), markdownReport(results, b));
  fs.writeFileSync(path.join(outDir, 'badge.md'), `${b.markdown}\n\n${b.url}\n`);
  return b;
}

async function cmdRun(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      skill: { type: 'string' },
      agent: { type: 'string', default: 'claude' },
      n: { type: 'string' },
      config: { type: 'string', default: 'skill-ab.yml' },
      tasks: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      out: { type: 'string' },
      force: { type: 'boolean', default: false },
      concurrency: { type: 'string' },
      seed: { type: 'string' },
      'agent-bin': { type: 'string' },
      'keep-workdirs': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
    strict: true,
  });
  if (!values.skill) throw new ConfigError('--skill <path> is required');
  if (!['claude', 'codex'].includes(values.agent)) throw new ConfigError('--agent must be claude or codex');
  const n = intOpt(values.n, 'n', 5);
  const concurrency = intOpt(values.concurrency, 'concurrency', 1);
  const seed = intOpt(values.seed, 'seed', crypto.randomInt(0, 2 ** 31), 0);
  const config = loadConfig(values.config);
  if (values.tasks) {
    const want = values.tasks.split(',').map((s) => s.trim()).filter(Boolean);
    const unknown = want.filter((id) => !config.tasks.some((t) => t.id === id));
    if (unknown.length) throw new ConfigError(`unknown task id(s): ${unknown.join(', ')}`);
    config.tasks = config.tasks.filter((t) => want.includes(t.id));
  }
  const skill = detectSkill(values.skill);
  const dryRun = values['dry-run'];

  let outDir = values.out ? path.resolve(values.out) : path.resolve('skill-ab-results', timestamp());
  if (fs.existsSync(outDir) && fs.readdirSync(outDir).length > 0 && !values.force) {
    if (values.out) throw new ConfigError(`${values.out} already has files in it; pass --force to write there anyway`);
    outDir = `${outDir}-${process.pid}`;
  }

  const log = values.json ? err : out;
  const total = 2 * n * config.tasks.length;
  log(`${dryRun ? 'DRY RUN (fake agent). ' : ''}${total} agent runs: ${config.tasks.length} task(s) x ${n} x 2 arms, agent ${values.agent}, skill ${skill.names.join(', ')}, seed ${seed}${values.seed === undefined ? ` (pass --seed ${seed} to repeat this run order)` : ''}`);
  const usedConcurrency = effectiveConcurrency(config.tasks.length * n, concurrency);
  if (usedConcurrency < concurrency) {
    log(`Running ${usedConcurrency} at a time, not ${concurrency}, so the runs go in at least 10 A/B batch pairs (fewer pairs would mix up the skill's effect with drift over time).`);
  }
  const userWarnings = [];
  if (!dryRun) {
    for (const p of findGlobalCopies(skill, values.agent, os.homedir(), process.env)) {
      const w = `${p} is installed for your user and matches the skill under test, so it may load in arm A too. Move it aside for a clean comparison.`;
      userWarnings.push(w);
      err(`Warning: ${w}`);
    }
  }

  // Agents run in their own process groups, so a closed terminal or a signal
  // to skill-ab doesn't reach them. Kill them ourselves and clean up.
  const keep = values['keep-workdirs'];
  const onSignal = () => {
    killAllChildren();
    if (keep) {
      const kept = [...keptTempDirs(), ...keepLiveTempDirs()];
      err(`\nstopped; agent processes killed. Working copies were kept (--keep-workdirs), ${kept.length} folder(s):`);
      for (const d of kept) err(`  ${d}`);
    } else {
      cleanupTempDirs();
      err('\nstopped; agent processes killed and throwaway copies removed. No results were written.');
    }
    process.exit(130);
  };
  // Safety net for crashes: never leave agents running or copies behind.
  const onExit = () => {
    killAllChildren();
    if (!keep) cleanupTempDirs();
  };
  const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const sig of SIGNALS) process.on(sig, onSignal);
  process.on('exit', onExit);

  const isTTY = process.stderr.isTTY;
  const results = await runExperiment({
    config,
    skill,
    agent: values.agent,
    n,
    dryRun,
    agentBin: values['agent-bin'] ? path.resolve(values['agent-bin']) : null,
    concurrency,
    seed,
    keepWorkdirs: keep,
    onWarning: (w) => err(`Warning: ${w}`),
    onProgress: ({ done, total: t, record }) => {
      const line = `[${done}/${t}] ${record.task} ${record.arm === 'A' ? 'without' : 'with'} skill #${record.rep}: ${record.status}${record.status === 'error' ? ` (${record.error})` : ''}`;
      if (isTTY) process.stderr.write(`\r\x1b[K${line}${done === t ? '\n' : ''}`);
      else err(line);
    },
  });
  for (const sig of SIGNALS) process.off(sig, onSignal);
  process.off('exit', onExit);
  results.warnings.push(...userWarnings);

  const b = writeOutputs(results, outDir);
  if (values.json) {
    out(JSON.stringify({ ...results, badge: b }, null, 2));
  } else {
    out('');
    out(terminalReport(results));
    out('');
    out(`Badge:  ${b.markdown}`);
    out(`Wrote:  ${path.relative(process.cwd(), outDir) || '.'}/{results.json,report.md,badge.md}`);
    if (results.keptWorkdirs) {
      out(`Kept ${results.keptWorkdirs.length} working copies (one folder per run, also listed in results.json):`);
      for (const d of results.keptWorkdirs) out(`  ${d}`);
    }
  }
  if (results.fixture_changed.length) {
    err(`skill-ab-eval: fixture changed during the run, so these results are not valid: ${results.fixture_changed.join(', ')}. Results were saved for inspection.`);
    return 1;
  }
  const s = results.summary;
  return s.A.graded === 0 || s.B.graded === 0 ? 2 : 0;
}

function cmdInit(argv) {
  const { values } = parseArgs({ args: argv, options: { force: { type: 'boolean', default: false } }, strict: true });
  const res = initProject(process.cwd(), { force: values.force });
  if (!res.ok) {
    err(`Not overwriting existing file(s): ${res.existing.join(', ')}. Pass --force to replace them.`);
    return 1;
  }
  for (const f of res.written) out(`created ${f}`);
  out('');
  out('Next: point --skill at your skill and try it without spending tokens:');
  out('  npx skill-ab-eval run --skill ./path/to/my-skill --dry-run');
  return 0;
}

// Check that a results.json has the shape we need, then recompute every
// number from its run records. The stored summary is never trusted: if it
// differs (hand-edited file, older version), say so and exit non-zero.
export function loadResults(file) {
  let results;
  try {
    results = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new ConfigError(`${file} is not a readable skill-ab-eval results.json (${e.code === 'ENOENT' ? 'file not found' : 'invalid JSON'})`);
  }
  const bad = (why) => {
    throw new ConfigError(`${file} is not a skill-ab-eval results.json: ${why}`);
  };
  if (!results || typeof results !== 'object' || Array.isArray(results)) bad('expected a JSON object');
  if (!Array.isArray(results.runs) || results.runs.length === 0) bad('no runs');
  for (const r of results.runs) {
    if (!r || typeof r !== 'object' || !['A', 'B'].includes(r.arm) || !['pass', 'fail', 'error'].includes(r.status) || typeof r.task !== 'string') bad('a run record is missing task, arm or status');
  }
  const taskIds = Array.isArray(results.tasks) && results.tasks.every((t) => t && typeof t.id === 'string') ? results.tasks.map((t) => t.id) : [...new Set(results.runs.map((r) => r.task))];
  const summary = summarize(results.runs, taskIds);
  const key = (sm) => sm && sm.A && sm.B && sm.comparison && JSON.stringify([sm.A.runs, sm.A.graded, sm.A.passes, sm.A.errors, sm.B.runs, sm.B.graded, sm.B.passes, sm.B.errors, sm.comparison.verdict]);
  const mismatch = key(results.summary) !== key(summary);
  return {
    results: {
      ...results,
      tasks: taskIds.map((id) => ({ id })),
      skill: results.skill && Array.isArray(results.skill.names) ? results.skill : { names: ['?'], kind: '?' },
      warnings: Array.isArray(results.warnings) ? results.warnings : [],
      fixture_changed: Array.isArray(results.fixture_changed) ? results.fixture_changed : [],
      summary,
    },
    mismatch,
  };
}

function cmdReport(argv) {
  const { positionals } = parseArgs({ args: argv, allowPositionals: true, options: {}, strict: true });
  if (positionals.length !== 1) throw new ConfigError('usage: skill-ab-eval report <results.json>');
  const { results, mismatch } = loadResults(positionals[0]);
  if (mismatch) err(`Warning: the summary stored in ${positionals[0]} does not match its run records (was it edited?). Showing numbers recomputed from the runs.`);
  out(terminalReport(results));
  out('');
  out(`Badge:  ${badge(results).markdown}`);
  return mismatch || results.fixture_changed.length ? 1 : 0;
}

export async function main(argv) {
  const [cmd, ...rest] = argv;
  try {
    if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
      out(HELP);
      return 0;
    }
    if (cmd === '-v' || cmd === '--version') {
      out(VERSION);
      return 0;
    }
    if (cmd === 'init') return cmdInit(rest);
    if (cmd === 'run') return await cmdRun(rest);
    if (cmd === 'report') return cmdReport(rest);
    err(`unknown command "${cmd}"\n\n${HELP}`);
    return 1;
  } catch (e) {
    // Config, argument and skill-path problems all end up here with a plain message.
    err(`skill-ab-eval: ${e.message}`);
    return 1;
  }
}
