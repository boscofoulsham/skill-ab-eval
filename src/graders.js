// Graders decide whether one agent run passed. A run passes only if every
// grader on its task passes. A grader that can't reach a verdict (judge
// crashed, unreadable answer) marks the run as an error. Errors count as
// fails in the headline numbers and are also shown separately; the comparison
// with errors left out is a second reading (see compareWithErrors in stats.js).
import fs from 'node:fs';
import path from 'node:path';
import { runProcess } from './proc.js';

const MAX_JUDGE_FILE = 50_000;

export async function runGrader(g, ctx) {
  switch (g.type) {
    case 'command':
      return gradeCommand(g, ctx);
    case 'regex':
      return gradeRegex(g, ctx);
    case 'file_exists':
      return gradeFileExists(g, ctx);
    case 'llm_judge':
      return gradeJudge(g, ctx);
    default:
      return { type: g.type, pass: false, error: true, detail: `unknown grader ${g.type}` };
  }
}

async function gradeCommand(g, { workdir, env }) {
  const r = await runProcess({ cmd: g.run, shell: true, cwd: workdir, env, timeoutMs: g.timeout * 1000 });
  if (r.spawnError) return { type: 'command', pass: false, error: true, detail: r.spawnError };
  if (r.timedOut) return { type: 'command', pass: false, detail: `\`${g.run}\` timed out after ${g.timeout}s` };
  const tail = (r.stderr || r.stdout).trim().split(/\r?\n/).slice(-3).join(' | ').slice(0, 300);
  return { type: 'command', pass: r.code === 0, detail: `\`${g.run}\` exited ${r.code}${r.code !== 0 && tail ? `: ${tail}` : ''}` };
}

function readTarget(target, workdir, finalText) {
  if (target === 'output') return { text: finalText || '' };
  const rel = target.slice(5);
  const p = path.join(workdir, rel);
  try {
    return { text: fs.readFileSync(p, 'utf8') };
  } catch {
    return { missing: rel };
  }
}

function gradeRegex(g, { workdir, finalText }) {
  const { text, missing } = readTarget(g.target, workdir, finalText);
  if (missing !== undefined) return { type: 'regex', pass: false, detail: `file ${missing} not found` };
  const matched = new RegExp(g.pattern, g.flags).test(text);
  const pass = g.negate ? !matched : matched;
  return { type: 'regex', pass, detail: `/${g.pattern}/${g.flags} ${matched ? 'matched' : 'did not match'} ${g.target}${g.negate ? ' (negated)' : ''}` };
}

function gradeFileExists(g, { workdir }) {
  const missing = g.paths.filter((p) => !fs.existsSync(path.join(workdir, p)));
  return { type: 'file_exists', pass: missing.length === 0, detail: missing.length ? `missing: ${missing.join(', ')}` : `found: ${g.paths.join(', ')}` };
}

export const JUDGE_MARKER = 'skill-ab judge';

export function buildJudgePrompt(g, { workdir, finalText }) {
  const parts = [
    `${JUDGE_MARKER}. You are grading the work of a coding agent. Be strict and literal.`,
    '',
    'Rubric:',
    g.rubric.trim(),
    '',
    "Agent's final message:",
    '<<<',
    (finalText || '(empty)').slice(0, MAX_JUDGE_FILE),
    '>>>',
  ];
  for (const f of g.files) {
    let body;
    try {
      body = fs.readFileSync(path.join(workdir, f), 'utf8').slice(0, MAX_JUDGE_FILE);
    } catch {
      body = '(file does not exist)';
    }
    parts.push('', `File ${f}:`, '<<<', body, '>>>');
  }
  parts.push('', 'Answer with PASS or FAIL as the first word of your reply, then one short sentence saying why.');
  return parts.join('\n');
}

export function parseJudgeVerdict(text) {
  const m = String(text || '').trim().match(/^[*_`"'\s]*(PASS|FAIL)\b/i);
  return m ? m[1].toUpperCase() : null;
}

async function gradeJudge(g, ctx) {
  if (!ctx.judge) return { type: 'llm_judge', pass: false, error: true, detail: 'no judge agent available' };
  const prompt = buildJudgePrompt(g, ctx);
  const res = await ctx.judge(prompt, g.timeout);
  if (res.error) return { type: 'llm_judge', pass: false, error: true, detail: `judge error: ${res.error}`, tokens: res.tokens || null };
  const verdict = parseJudgeVerdict(res.finalText);
  if (!verdict) return { type: 'llm_judge', pass: false, error: true, detail: `judge answer had no PASS/FAIL: ${String(res.finalText).slice(0, 120)}`, tokens: res.tokens || null };
  return { type: 'llm_judge', pass: verdict === 'PASS', detail: String(res.finalText).trim().split(/\r?\n/)[0].slice(0, 200), tokens: res.tokens || null };
}
