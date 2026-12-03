// Turn results into a terminal table, a Markdown report and a badge.
import { pText, MIN_RUNS_PER_ARM, MIN_BATCH_PAIRS } from './stats.js';

const pct = (x) => (Number.isFinite(x) ? `${Math.round(x * 100)}%` : 'n/a');
const signed = (x, unit = '') => (Number.isFinite(x) ? `${x > 0 ? '+' : x < 0 ? '-' : '±'}${Math.abs(Math.round(x))}${unit}` : 'n/a');
const int = (x) => (Number.isFinite(x) ? Math.round(x).toLocaleString('en-US') : 'n/a');
const usd = (x) => (Number.isFinite(x) ? `$${x.toFixed(4)}` : 'n/a');
const secs = (ms) => (Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)}s` : 'n/a');

// "13,510" or, when some runs didn't report tokens, "13,510 (14/20 runs)".
function tokensCell(arm) {
  if (!arm.tokensReported) return 'not reported';
  return `${int(arm.tokensMedian)}${arm.tokensReported < arm.runs ? ` (${arm.tokensReported}/${arm.runs} runs)` : ''}`;
}

function costCell(arm) {
  const n = Number.isInteger(arm.costReported) ? arm.costReported : null;
  return `${usd(arm.costMeanUsd)}${n && n < arm.runs ? ` (${n}/${arm.runs} runs)` : ''}`;
}

function tokensNote(s) {
  if (!Number.isFinite(s.tokensChange)) return null;
  const base = `${signed(s.tokensChange * 100, '%')} median tokens per run with the skill, over every run that reported tokens (errored runs included)`;
  if (!s.tokensComplete) return `${base}. Not on the badge: tokens were reported for ${s.A.tokensReported}/${s.A.runs} runs in A and ${s.B.tokensReported}/${s.B.runs} in B (timeouts and crashes report none).`;
  if (s.tokensAgree === false) {
    const graded = Number.isFinite(s.tokensChangeGraded) ? `${signed(s.tokensChangeGraded * 100, '%')}` : 'not available';
    return `${base}. Not on the badge: leaving errored runs out, the change is ${graded}, so the direction comes from the errored runs.`;
  }
  return `${base}. Descriptive only, not tested for significance.`;
}

// Headline pass rate: passes out of ALL runs (an errored run counts as a fail).
function rateCell(arm, ci) {
  if (!arm.runs) return 'no runs';
  return `${arm.passes}/${arm.runs}  ${pct(arm.passes / arm.runs)} [${pct(ci.low)}-${pct(ci.high)}]`;
}

// Same, leaving errored runs out.
function gradedCell(arm, ci) {
  if (!arm.graded) return 'no graded runs';
  return `${arm.passes}/${arm.graded}  ${pct(arm.passes / arm.graded)} [${pct(ci.low)}-${pct(ci.high)}]`;
}

const SUFFIX = {
  'too-small': ' (too few runs)',
  'errors-disagree': ' (inconclusive: errors)',
  'few-batches': ' (too few batches)',
};

// shields.io static badge: https://img.shields.io/badge/<label>-<message>-<color>
// In the path, "-" is written "--", "_" is written "__", and spaces may be
// written %20. Docs: https://shields.io/badges/static-badge
export function shieldsEscape(s) {
  return encodeURIComponent(String(s).replace(/-/g, '--').replace(/_/g, '__')).replace(/\(/g, '%28').replace(/\)/g, '%29');
}

export function badge(results) {
  const s = results.summary;
  const c = s.comparison;
  const runsOf = (arm) => (Number.isFinite(arm.runs) ? arm.runs : arm.graded);
  const n = Math.min(runsOf(s.A), runsOf(s.B));
  const errors = (s.A.errors || 0) + (s.B.errors || 0);
  const label = results.dry_run ? 'skill-ab-eval (dry run)' : 'skill-ab-eval';
  let message;
  let color = 'lightgrey';
  if (results.fixture_changed && results.fixture_changed.length) {
    message = 'invalid run (fixture changed)';
  } else if (c.verdict === 'no-data') {
    message = 'no graded runs';
  } else {
    const parts = [`${signed(c.diff.diff * 100)} pts pass rate`];
    // Tokens go on the badge only when every run in both arms reported them
    // (otherwise the two medians cover different runs), and, with errored
    // runs, only when leaving them out doesn't change the direction (see
    // summarize).
    // With errored runs, the badge shows whichever of the two changes (all runs,
    // finished runs only) is closer to zero, so errors can't inflate the size of
    // a saving or a cost either.
    if (Number.isFinite(s.tokensChange) && s.tokensComplete && s.tokensAgree !== false) {
      let t = s.tokensChange;
      if (errors && Number.isFinite(s.tokensChangeGraded) && Math.abs(s.tokensChangeGraded) < Math.abs(t)) t = s.tokensChangeGraded;
      parts.push(`${signed(t * 100, '%')} tokens`);
    }
    parts.push(`n=${n}/arm`);
    if (errors) parts.push(`${errors} errored`);
    message = parts.join(', ');
    // Colour only when the error-aware verdict (see compareWithErrors) is decisive.
    if (c.verdict === 'better') color = 'brightgreen';
    else if (c.verdict === 'worse') color = 'red';
    else message += SUFFIX[c.verdict] || ' (not significant)';
  }
  const url = `https://img.shields.io/badge/${shieldsEscape(label)}-${shieldsEscape(message)}-${color}`;
  return { label, message, color, url, markdown: `![${label}: ${message}](${url})` };
}

function pad(s, w) {
  s = String(s);
  return s.length >= w ? s : s + ' '.repeat(w - s.length);
}

export function terminalReport(results) {
  const s = results.summary;
  const c = s.comparison;
  const lines = [];
  if (results.dry_run) lines.push('DRY RUN: fake agent, simulated numbers. Nothing here says anything about your skill.', '');
  lines.push(`skill-ab-eval  agent: ${results.agent}  skill: ${results.skill.names.join(', ')} (${results.skill.kind})  tasks: ${results.tasks.length}  runs per task per arm: ${results.n}${results.seed !== undefined ? `  seed: ${results.seed}` : ''}`);
  lines.push('');
  const W = [26, 30, 30];
  const row = (a, b, d) => lines.push(pad(a, W[0]) + pad(b, W[1]) + d);
  row('', 'A: without skill', 'B: with skill');
  row('pass rate [95% CI]', rateCell(s.A, c.a), rateCell(s.B, c.b));
  const errs = s.A.errors + s.B.errors;
  if (errs && c.graded) row('  errors left out', gradedCell(s.A, c.graded.a), gradedCell(s.B, c.graded.b));
  row('errored (= fail above)', s.A.errors, s.B.errors);
  row('median tokens', tokensCell(s.A), tokensCell(s.B));
  row('mean cost', costCell(s.A), costCell(s.B));
  row('median wall time', secs(s.A.wallMedianMs), secs(s.B.wallMedianMs));
  lines.push('');
  row('per task (pass/runs)', 'A', 'B');
  for (const t of s.perTask) row(`  ${t.task}`, `${t.A.passes}/${t.A.runs}${t.A.errors ? ` (${t.A.errors} err)` : ''}`, `${t.B.passes}/${t.B.runs}${t.B.errors ? ` (${t.B.errors} err)` : ''}`);
  lines.push('');
  lines.push(`Verdict: ${c.message}`);
  const tn = tokensNote(s);
  if (tn) lines.push(`Tokens: ${tn}`);
  if (c.plan && !['better', 'worse', 'no-data', 'few-batches'].includes(c.verdict)) {
    lines.push(`Planning: to reliably detect ${pct(c.plan.from)} -> ${pct(c.plan.to)} you'd need about ${c.plan.perArm} runs per arm.`);
  }
  if (errs) {
    const first = results.runs.find((r) => r.status === 'error');
    lines.push(`Warning: ${errs} run(s) errored. They count as failures above. First error: ${first ? first.error : 'n/a'}`);
  }
  if (results.fixture_changed && results.fixture_changed.length) {
    lines.push(`ERROR: fixture changed during the run, so these results are not valid: ${results.fixture_changed.join(', ')}`);
  }
  for (const w of results.warnings || []) lines.push(`Warning: ${w}`);
  return lines.join('\n');
}

export function markdownReport(results, badgeInfo = badge(results)) {
  const s = results.summary;
  const c = s.comparison;
  const L = [];
  L.push(`# skill-ab-eval report`);
  L.push('');
  if (results.dry_run) L.push('> **Dry run.** These numbers come from a fake agent and say nothing about the skill.', '');
  if (results.fixture_changed && results.fixture_changed.length) {
    L.push(`> **Not valid:** the original fixture changed during the run (${results.fixture_changed.join(', ')}).`, '');
  }
  L.push(badgeInfo.markdown);
  L.push('');
  L.push(`- Agent: \`${results.agent}\``);
  L.push(`- Skill: ${results.skill.names.map((x) => `\`${x}\``).join(', ')} (${results.skill.kind})`);
  L.push(`- Tasks: ${results.tasks.length}, runs per task per arm: ${results.n}, seed: ${results.seed}${Number.isInteger(s.batchPairs) ? `, A/B batch pairs: ${s.batchPairs}` : ''}`);
  L.push(`- Date: ${results.created_at}`);
  L.push('');
  L.push(`**Verdict:** ${c.message}`);
  L.push('');
  L.push('| | A: without skill | B: with skill |');
  L.push('|---|---|---|');
  L.push(`| Pass rate, errors count as fails [95% Wilson CI] | ${rateCell(s.A, c.a)} | ${rateCell(s.B, c.b)} |`);
  if (s.A.errors + s.B.errors && c.graded) L.push(`| Pass rate, errors left out | ${gradedCell(s.A, c.graded.a)} | ${gradedCell(s.B, c.graded.b)} |`);
  L.push(`| Errored runs | ${s.A.errors} | ${s.B.errors} |`);
  L.push(`| Timed out | ${s.A.timeouts} | ${s.B.timeouts} |`);
  L.push(`| Median tokens per run (all runs that reported them) | ${tokensCell(s.A)} | ${tokensCell(s.B)} |`);
  L.push(`| Mean cost per run (all runs that reported it) | ${costCell(s.A)} | ${costCell(s.B)} |`);
  L.push(`| Total cost | ${usd(s.A.costTotalUsd)} | ${usd(s.B.costTotalUsd)} |`);
  L.push(`| Median wall time | ${secs(s.A.wallMedianMs)} | ${secs(s.B.wallMedianMs)} |`);
  L.push('');
  const tn = tokensNote(s);
  L.push(`Difference in pass rate (B - A): ${signed(c.diff.diff * 100)} points, 95% CI ${signed(c.diff.low * 100)} to ${signed(c.diff.high * 100)} (Newcombe). Fisher exact test ${pText(c.p)}.`);
  if (tn) L.push(`Token change: ${tn}`);
  if (c.plan && !['better', 'worse', 'no-data', 'few-batches'].includes(c.verdict)) {
    L.push(`To reliably detect ${pct(c.plan.from)} -> ${pct(c.plan.to)} (80% power, alpha 0.05) you'd need about ${c.plan.perArm} runs per arm.`);
  }
  L.push('');
  L.push('## Per task');
  L.push('');
  L.push('| Task | A pass/runs | B pass/runs | A errors | B errors |');
  L.push('|---|---|---|---|---|');
  for (const t of s.perTask) L.push(`| ${t.task} | ${t.A.passes}/${t.A.runs} | ${t.B.passes}/${t.B.runs} | ${t.A.errors} | ${t.B.errors} |`);
  L.push('');
  L.push('Per-task counts are small; read them as hints about where the skill matters, not as results.');
  L.push('');
  L.push('## Method');
  L.push('');
  L.push('- Each run starts from a fresh copy of the task fixture. Arm B is the same copy with the skill installed where the agent looks for it.');
  L.push(`- Each run gets its own temp folder. Runs go in batches that are all one arm, paired A/B in ABBA order from a seeded random start, with the batch size capped so there are at least ${MIN_BATCH_PAIRS} pairs when there are enough runs. Below ${MIN_BATCH_PAIRS} pairs a significant result is not called better or worse. The skill is removed again before graders run, so graders see the same tree in both arms.`);
  L.push('- A run passes only if every grader on its task passes. A run where the agent or a grader errored counts as a fail in the headline numbers. The comparison is also done with errored runs left out, and "better"/"worse" is only claimed when both agree.');
  L.push(`- Pass rates use Wilson 95% intervals; the difference uses Newcombe's interval; the test is two-sided Fisher exact on pass/fail counts pooled across tasks. Below ${MIN_RUNS_PER_ARM} runs per arm, a non-significant result is reported as "too small to tell".`);
  L.push('- Results only describe these tasks with this agent and model. They do not generalise to other tasks.');
  const errs = results.runs.filter((r) => r.status === 'error');
  if (errs.length) {
    L.push('');
    L.push('## Errors');
    L.push('');
    for (const r of errs.slice(0, 20)) L.push(`- ${r.task} ${r.arm}#${r.rep}: ${String(r.error).replace(/\n/g, ' ')}`);
    if (errs.length > 20) L.push(`- ... and ${errs.length - 20} more (see results.json)`);
  }
  L.push('');
  return L.join('\n');
}
