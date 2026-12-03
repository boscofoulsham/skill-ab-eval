// Load and validate skill-ab.yml.
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

export const GRADER_TYPES = ['command', 'regex', 'file_exists', 'llm_judge'];
export const MAX_TIMEOUT_S = 604800;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export class ConfigError extends Error {}

export function loadConfig(file) {
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) throw new ConfigError(`config not found: ${file} (run \`npx skill-ab-eval init\` to create one)`);
  let doc;
  try {
    doc = YAML.parse(fs.readFileSync(abs, 'utf8'));
  } catch (err) {
    throw new ConfigError(`${file}: YAML error: ${err.message}`);
  }
  return validateConfig(doc, path.dirname(abs), file);
}

export function validateConfig(doc, baseDir, label = 'skill-ab.yml') {
  const fail = (msg) => {
    throw new ConfigError(`${label}: ${msg}`);
  };
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) fail('expected a mapping at the top level');
  if (!Array.isArray(doc.tasks) || doc.tasks.length === 0) fail('`tasks` must be a non-empty list');
  const timeout = numberOr(doc.timeout, 600, 'timeout', fail);
  const agentArgs = { claude: [], codex: [] };
  if (doc.agent_args !== undefined) {
    if (typeof doc.agent_args !== 'object' || Array.isArray(doc.agent_args)) fail('`agent_args` must map agent name to a list of strings');
    for (const [k, v] of Object.entries(doc.agent_args)) {
      if (!(k in agentArgs)) fail(`agent_args: unknown agent "${k}" (use claude or codex)`);
      if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) fail(`agent_args.${k} must be a list of strings`);
      agentArgs[k] = v;
    }
  }
  const seen = new Set();
  const tasks = doc.tasks.map((t, i) => {
    const where = `tasks[${i}]`;
    if (!t || typeof t !== 'object') fail(`${where} must be a mapping`);
    const id = t.id === undefined ? `task-${i + 1}` : String(t.id);
    if (!ID_RE.test(id)) fail(`${where}.id "${id}" must be letters, digits, . _ - (max 64 chars)`);
    if (seen.has(id)) fail(`duplicate task id "${id}"`);
    seen.add(id);
    if (typeof t.prompt !== 'string' || !t.prompt.trim()) fail(`${where} (${id}) needs a non-empty prompt`);
    const prompt = t.prompt.trim();
    if (prompt.startsWith('-')) fail(`${where} (${id}): prompt can't start with "-" (agent CLIs would read it as a flag)`);
    let fixture = null;
    if (t.fixture !== undefined && t.fixture !== null) {
      fixture = path.resolve(baseDir, String(t.fixture));
      if (!fs.existsSync(fixture) || !fs.statSync(fixture).isDirectory()) fail(`${where} (${id}): fixture folder not found: ${t.fixture}`);
    }
    let graders = t.graders !== undefined ? t.graders : t.grader !== undefined ? [t.grader] : null;
    if (!Array.isArray(graders) || graders.length === 0) fail(`${where} (${id}) needs at least one grader`);
    graders = graders.map((g, j) => validateGrader(g, `${where}.graders[${j}]`, fail));
    const taskTimeout = numberOr(t.timeout, timeout, `${where}.timeout`, fail);
    let dryRun = null;
    if (t.dry_run && typeof t.dry_run === 'object' && typeof t.dry_run.solve === 'string') dryRun = { solve: t.dry_run.solve };
    return { id, prompt, fixture, graders, timeout: taskTimeout, dryRun };
  });
  return { timeout, agentArgs, tasks, baseDir };
}

function numberOr(v, dflt, name, fail) {
  if (v === undefined || v === null) return dflt;
  if (typeof v !== 'number' || !(v > 0)) fail(`${name} must be a positive number of seconds`);
  // Node timers can't go past ~24.8 days; anything near that is a typo anyway.
  if (v > MAX_TIMEOUT_S) fail(`${name} must be at most ${MAX_TIMEOUT_S} seconds (1 week)`);
  return v;
}

function validateGrader(g, where, fail) {
  if (!g || typeof g !== 'object') fail(`${where} must be a mapping with a type`);
  if (!GRADER_TYPES.includes(g.type)) fail(`${where}: unknown grader type "${g.type}" (use ${GRADER_TYPES.join(', ')})`);
  switch (g.type) {
    case 'command':
      if (typeof g.run !== 'string' || !g.run.trim()) fail(`${where}: command grader needs \`run\``);
      return { type: 'command', run: g.run, timeout: numberOr(g.timeout, 120, `${where}.timeout`, fail) };
    case 'regex': {
      if (typeof g.pattern !== 'string') fail(`${where}: regex grader needs \`pattern\``);
      const flags = g.flags === undefined ? '' : String(g.flags);
      try {
        new RegExp(g.pattern, flags);
      } catch (err) {
        fail(`${where}: bad regex: ${err.message}`);
      }
      const target = g.target === undefined ? 'output' : String(g.target);
      if (target !== 'output' && !target.startsWith('file:')) fail(`${where}: target must be "output" or "file:<path>"`);
      if (target.startsWith('file:')) checkRelPath(target.slice(5), where, fail);
      return { type: 'regex', pattern: g.pattern, flags, target, negate: g.negate === true };
    }
    case 'file_exists': {
      const paths = Array.isArray(g.path) ? g.path : [g.path];
      if (paths.length === 0 || paths.some((p) => typeof p !== 'string' || !p)) fail(`${where}: file_exists grader needs \`path\``);
      paths.forEach((p) => checkRelPath(p, where, fail));
      return { type: 'file_exists', paths };
    }
    case 'llm_judge': {
      if (typeof g.rubric !== 'string' || !g.rubric.trim()) fail(`${where}: llm_judge grader needs \`rubric\``);
      const files = g.files === undefined ? [] : g.files;
      if (!Array.isArray(files) || files.some((f) => typeof f !== 'string')) fail(`${where}: files must be a list of paths`);
      files.forEach((p) => checkRelPath(p, where, fail));
      return { type: 'llm_judge', rubric: g.rubric, files, timeout: numberOr(g.timeout, 180, `${where}.timeout`, fail) };
    }
  }
  return null;
}

// Grader paths are relative to the throwaway working copy and must stay in it.
function checkRelPath(p, where, fail) {
  const norm = path.normalize(p);
  if (path.isAbsolute(p) || norm === '..' || norm.startsWith(`..${path.sep}`)) fail(`${where}: path "${p}" must be relative and inside the task's working copy`);
}
