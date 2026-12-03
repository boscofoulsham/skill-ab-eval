// Work out what kind of "skill" the user pointed us at, and install it into a
// throwaway working directory for arm B.
//
// Supported inputs:
//   1. A skill folder with SKILL.md at its root.
//   2. A folder of skill folders (each child has SKILL.md), e.g. a skills repo.
//   3. An instructions file (CLAUDE.md, AGENTS.md or any .md file).
//
// Where each agent looks (checked Dec 2026):
//   Claude Code project skills: <cwd>/.claude/skills/<skill-name>/SKILL.md
//     https://code.claude.com/docs/en/skills  ("Choose where skills load" table)
//   Claude Code project instructions: ./CLAUDE.md, read at launch; AGENTS.md is
//     read only when no CLAUDE.md exists. https://code.claude.com/docs/en/memory
//   Codex repo skills: $CWD/.agents/skills/<skill-name>/SKILL.md
//     https://learn.chatgpt.com/docs/build-skills
//   Codex project instructions: AGENTS.md from project root down to cwd
//     https://learn.chatgpt.com/docs/agent-configuration/agents-md.md
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { copyFixture } from './fixture.js';

export const SKILL_DIRS = {
  claude: path.join('.claude', 'skills'),
  codex: path.join('.agents', 'skills'),
};

export const INSTRUCTION_FILES = {
  claude: 'CLAUDE.md',
  codex: 'AGENTS.md',
};

// Minimal frontmatter reader: we only need `name`.
export function readSkillName(skillDir) {
  const text = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8').replace(/^\uFEFF/, '');
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (m) {
    const line = m[1].split(/\r?\n/).find((l) => /^name\s*:/.test(l));
    if (line) {
      const v = line.replace(/^name\s*:\s*/, '').trim().replace(/^["']|["']$/g, '');
      if (v) return v;
    }
  }
  return path.basename(path.resolve(skillDir));
}

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function detectSkill(input) {
  const abs = path.resolve(input);
  if (!fs.existsSync(abs)) throw new Error(`--skill path not found: ${input}`);
  const st = fs.statSync(abs);
  if (st.isFile()) {
    if (!/\.md$/i.test(abs)) throw new Error(`--skill file must be a Markdown file (CLAUDE.md, AGENTS.md, ...): ${input}`);
    return { kind: 'instructions', path: abs, names: [path.basename(abs)] };
  }
  if (fs.existsSync(path.join(abs, 'SKILL.md'))) {
    const name = checkName(readSkillName(abs), abs);
    return { kind: 'skill', path: abs, skills: [{ dir: abs, name }], names: [name] };
  }
  const children = fs
    .readdirSync(abs, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(abs, d.name, 'SKILL.md')))
    .map((d) => path.join(abs, d.name))
    .sort();
  if (children.length > 0) {
    const skills = children.map((dir) => ({ dir, name: checkName(readSkillName(dir), dir) }));
    const seen = new Set();
    for (const s of skills) {
      if (seen.has(s.name)) throw new Error(`two skills are both named "${s.name}" in ${input}`);
      seen.add(s.name);
    }
    return { kind: 'skills', path: abs, skills, names: skills.map((s) => s.name) };
  }
  for (const f of ['CLAUDE.md', 'AGENTS.md']) {
    if (fs.existsSync(path.join(abs, f))) {
      return { kind: 'instructions', path: path.join(abs, f), names: [f] };
    }
  }
  throw new Error(`no SKILL.md, skill folders, CLAUDE.md or AGENTS.md found in ${input}`);
}

function checkName(name, dir) {
  if (!SAFE_NAME.test(name)) {
    throw new Error(`skill name "${name}" in ${dir} is not a safe folder name (letters, digits, . _ - only)`);
  }
  return name;
}

// Install the skill into workdir for the given agent.
// Returns { written, skipped, undo }: what was written (for the report),
// symlinks inside the skill that were not copied, and the steps that
// uninstallSkill() needs to put the working copy back the way arm A has it.
export function installSkill(skill, workdir, agent) {
  const written = [];
  const skipped = [];
  const undo = [];
  if (skill.kind === 'instructions') {
    let name = INSTRUCTION_FILES[agent];
    // Claude Code reads a project's AGENTS.md only when there is no CLAUDE.md
    // (https://code.claude.com/docs/en/memory#agents-md). If the fixture relies
    // on AGENTS.md, creating CLAUDE.md would hide it in arm B, so add to
    // AGENTS.md instead.
    if (agent === 'claude' && fs.existsSync(path.join(workdir, 'AGENTS.md')) && !['CLAUDE.md', 'CLAUDE.local.md', path.join('.claude', 'CLAUDE.md')].some((f) => fs.existsSync(path.join(workdir, f)))) {
      name = 'AGENTS.md';
    }
    const target = path.join(workdir, name);
    const body = fs.readFileSync(skill.path, 'utf8');
    if (fs.existsSync(target)) {
      // The fixture already has its own instructions: keep them and add ours
      // after, so arm B = arm A + the file under test.
      const existing = fs.readFileSync(target, 'utf8');
      fs.writeFileSync(target, `${existing.replace(/\s*$/, '')}\n\n${body}`);
      undo.push({ restore: target, content: existing });
      written.push(`${name} (appended)`);
    } else {
      fs.writeFileSync(target, body);
      undo.push({ remove: target });
      written.push(name);
    }
    return { written, skipped, undo };
  }
  // Note which folders we create, so they can be removed again.
  const parts = SKILL_DIRS[agent].split(path.sep);
  let cur = workdir;
  const created = [];
  for (const part of parts) {
    cur = path.join(cur, part);
    if (!fs.existsSync(cur)) created.push(cur);
  }
  const base = path.join(workdir, SKILL_DIRS[agent]);
  for (const s of skill.skills) {
    const dest = path.join(base, s.name);
    // preflightContamination() normally catches this before any run.
    if (fs.existsSync(dest)) throw new Error(`fixture already contains ${path.relative(workdir, dest)}; arm A would not be skill-free`);
  }
  fs.mkdirSync(base, { recursive: true });
  for (const s of skill.skills) {
    const dest = path.join(base, s.name);
    const res = copyFixture(s.dir, dest);
    for (const k of res.skipped) skipped.push(`${s.name}/${k}`);
    undo.push({ remove: dest });
    written.push(path.join(SKILL_DIRS[agent], s.name).split(path.sep).join('/'));
  }
  for (const dir of created.reverse()) undo.push({ rmdirIfEmpty: dir });
  return { written, skipped, undo };
}

// Put arm B's working copy back to what arm A had, so graders see the same
// tree in both arms (a grader that counts files or reads CLAUDE.md would
// otherwise score B differently for reasons that have nothing to do with the
// agent). Agent edits to the instruction file itself are lost; that is fine
// because the file under test is not part of the task's output.
export function uninstallSkill(undo) {
  for (const step of undo) {
    if (step.remove) fs.rmSync(step.remove, { recursive: true, force: true });
    else if (step.restore) fs.writeFileSync(step.restore, step.content);
    else if (step.rmdirIfEmpty) {
      try {
        if (fs.readdirSync(step.rmdirIfEmpty).length === 0) fs.rmdirSync(step.rmdirIfEmpty);
      } catch {
        /* gone or not empty */
      }
    }
  }
}

function sha(text) {
  return crypto.createHash('sha256').update(normalize(text)).digest('hex');
}

// Compare text ignoring line endings, BOM and runs of whitespace.
function normalize(text) {
  return String(text).replace(/^\uFEFF/, '').replace(/\s+/g, ' ').trim();
}

function readText(p) {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

// The body of a SKILL.md with its YAML frontmatter taken off.
export function skillBody(text) {
  return String(text).replace(/^\uFEFF/, '').replace(/^---\r?\n[\s\S]*?\r?\n---[^\n]*(\r?\n|$)/, '');
}

// Text used to spot a slightly edited copy of a skill: the whole SKILL.md
// (description and body) without its `name:` line, lower-cased, whitespace
// collapsed. The name is left out because a renamed copy is the case we want.
function fuzzyText(text) {
  return normalize(String(text).replace(/^\uFEFF/, '').replace(/^name\s*:.*$/m, '')).toLowerCase();
}

function shingles(text, k = 5) {
  const set = new Set();
  if (text.length < k) {
    if (text) set.add(text);
    return set;
  }
  for (let i = 0; i + k <= text.length; i++) set.add(text.slice(i, i + k));
  return set;
}

// Jaccard similarity of character 5-gram shingles (0..1). One word changed in
// a short skill still scores ~0.85; unrelated skills score well under 0.3.
export function similarity(textA, textB) {
  const a = shingles(fuzzyText(textA));
  const b = shingles(fuzzyText(textB));
  if (a.size === 0 || b.size === 0) return 0;
  let both = 0;
  for (const x of a) if (b.has(x)) both++;
  return both / (a.size + b.size - both);
}

export const NEAR_COPY = 0.8;

// A skill body shorter than this could turn up in a CLAUDE.md by chance.
const MIN_BODY_MATCH = 20;

const SKIP_DIRS = new Set(['node_modules', '.git']);

function walkFiles(dir, visit, depth = 0) {
  if (depth > 12) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walkFiles(p, visit, depth + 1);
    } else if (e.isFile()) visit(p, e.name);
    else if (e.isSymbolicLink()) {
      // .claude/rules supports symlinked rule files; follow links to files only.
      try {
        if (fs.statSync(p).isFile()) visit(p, e.name);
      } catch {
        /* dangling */
      }
    }
  }
}

function skillFingerprints(skill) {
  return skill.skills.map((s) => {
    const text = fs.readFileSync(path.join(s.dir, 'SKILL.md'), 'utf8');
    return { name: s.name, hash: sha(text), text, body: normalize(skillBody(text)) };
  });
}

const INSTRUCTION_NAMES = new Set(['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'AGENTS.override.md']);

// Claude Code loads every .md under .claude/rules/ (recursively) as project
// instructions; rules without `paths` frontmatter load at launch, the rest
// when Claude touches matching files. https://code.claude.com/docs/en/memory
// ("Organize rules with .claude/rules/"). We check all of them.
function isRulesFile(relParts) {
  if (!/\.md$/i.test(relParts[relParts.length - 1])) return false;
  for (let i = 0; i + 1 < relParts.length - 1; i++) if (relParts[i] === '.claude' && relParts[i + 1] === 'rules') return true;
  return false;
}

// `@path` imports in a CLAUDE.md (also expanded inside AGENTS.md and rules).
// From https://code.claude.com/docs/en/memory ("Import additional files"):
// relative paths resolve against the importing file, absolute and ~/ paths
// are allowed, a backslash escapes a space, a quoted path isn't imported,
// code spans and fenced code blocks are skipped, and imports nest up to four
// hops.
export const MAX_IMPORT_HOPS = 4;

export function parseImports(text) {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
  const out = [];
  let fence = null;
  for (const line of lines) {
    const f = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (f) {
      if (!fence) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
      continue;
    }
    if (fence) continue;
    const plain = line.replace(/(`+)[\s\S]*?\1/g, ' ');
    const re = /(?:^|\s)@((?:\\ |[^\s"'`])+)/g;
    let m;
    while ((m = re.exec(plain))) out.push(m[1].replace(/\\ /g, ' '));
  }
  return out;
}

function resolveImport(spec, fromFile, home) {
  const base = spec.startsWith('~/') ? path.join(home, spec.slice(2)) : path.isAbsolute(spec) ? spec : path.resolve(path.dirname(fromFile), spec);
  // "see @docs/x.md." -- try without trailing punctuation too.
  for (const cand of [base, base.replace(/[.,;:!?)\]]+$/, '')]) {
    try {
      if (fs.statSync(cand).isFile()) return fs.realpathSync(cand);
    } catch {
      /* not there */
    }
  }
  return null;
}

// Every file the agent would read as instructions, starting from `seeds`
// ({ path, why }) and following @imports up to MAX_IMPORT_HOPS deep.
// `labelOf` turns a path into what we show the user.
function withImports(seeds, home, labelOf) {
  const out = [];
  const seen = new Set();
  const queue = seeds.map((s) => ({ ...s, hops: 0 }));
  while (queue.length) {
    const item = queue.shift();
    let real;
    try {
      real = fs.realpathSync(item.path);
    } catch {
      continue;
    }
    if (seen.has(real)) continue;
    seen.add(real);
    const text = readText(real);
    if (text === null) continue;
    const label = labelOf(item.path);
    out.push({ ...item, label, real, text });
    if (item.hops >= MAX_IMPORT_HOPS) continue;
    for (const spec of parseImports(text)) {
      const target = resolveImport(spec, item.path, home);
      if (target && !seen.has(target)) queue.push({ path: target, why: `imported by ${label}`, hops: item.hops + 1 });
    }
  }
  return out;
}

// Instruction sources inside a fixture: CLAUDE.md / AGENTS.md files at any
// depth, .claude/rules/**/*.md, and whatever those import.
function fixtureInstructionSeeds(root) {
  const seeds = [];
  walkFiles(root, (p, name) => {
    const parts = path.relative(root, p).split(path.sep);
    if (INSTRUCTION_NAMES.has(name)) seeds.push({ path: p, why: null });
    else if (isRulesFile(parts)) seeds.push({ path: p, why: 'a .claude/rules file' });
  });
  return seeds;
}

// The user's own instruction files, which load in BOTH arms.
function userInstructionSeeds(agent, home) {
  if (agent !== 'claude') {
    return [path.join(home, '.codex', 'AGENTS.md'), path.join(home, '.codex', 'AGENTS.override.md')].filter((f) => fs.existsSync(f)).map((f) => ({ path: f, why: null }));
  }
  const seeds = [];
  const top = path.join(home, '.claude', 'CLAUDE.md');
  if (fs.existsSync(top)) seeds.push({ path: top, why: null });
  // ~/.claude/rules/ applies to every project (same docs page, "User-level rules").
  walkFiles(path.join(home, '.claude', 'rules'), (p) => {
    if (/\.md$/i.test(p)) seeds.push({ path: p, why: 'a user rules file' });
  });
  return seeds;
}

// Before any agent run: make sure the fixture doesn't already contain what
// we're testing. If it does, arm A isn't "without the skill" and the whole
// comparison is meaningless, so refuse instead of spending tokens.
// Returns a list of problems (empty = fine).
export function preflightContamination(skill, fixtureDir, home = os.homedir()) {
  const problems = [];
  const root = fs.realpathSync(fixtureDir);
  const rel = (p) => {
    const r = path.relative(root, p);
    return (r.startsWith('..') || path.isAbsolute(r) ? p : r).split(path.sep).join('/');
  };
  const sources = withImports(fixtureInstructionSeeds(root), home, rel);
  const where = (s) => (s.why ? ` (${s.why})` : '');

  if (skill.kind === 'instructions') {
    const body = normalize(fs.readFileSync(skill.path, 'utf8'));
    if (!body) return problems;
    const self = fs.realpathSync(skill.path);
    for (const s of sources) {
      if (s.real === self) problems.push(`${s.label} is the instructions file under test${where(s)}`);
      else if (normalize(s.text).includes(body)) problems.push(`${s.label} already contains the instructions under test${where(s)}`);
    }
    return problems;
  }
  const want = skillFingerprints(skill);
  walkFiles(root, (p, name) => {
    if (name !== 'SKILL.md') return;
    const dir = path.dirname(p);
    let fileName;
    try {
      fileName = readSkillName(dir);
    } catch {
      return;
    }
    const hash = sha(fs.readFileSync(p, 'utf8'));
    for (const w of want) {
      if (fileName === w.name) problems.push(`${rel(p)} is a skill named "${w.name}"`);
      else if (hash === w.hash) problems.push(`${rel(p)} has the same content as skill "${w.name}"`);
    }
  });
  // The skill's instructions pasted into an always-loaded file: arm A has
  // them too, just not as a skill.
  for (const s of sources) {
    const text = normalize(s.text);
    for (const w of want) {
      if (w.body.length >= MIN_BODY_MATCH && text.includes(w.body)) problems.push(`${s.label} already contains the body of skill "${w.name}"${where(s)}`);
    }
  }
  return problems;
}

// Warnings (not refusals) for SKILL.md files in the fixture that look like a
// slightly edited copy of the skill under test under another name. Similarity
// is a heuristic, so this warns instead of stopping the run.
export function findNearCopies(skill, fixtureDir) {
  if (skill.kind === 'instructions') return [];
  const warnings = [];
  const root = fs.realpathSync(fixtureDir);
  const want = skillFingerprints(skill);
  walkFiles(root, (p, name) => {
    if (name !== 'SKILL.md') return;
    const text = readText(p);
    if (text === null) return;
    for (const w of want) {
      if (sha(text) === w.hash) continue; // exact copies are refused by preflightContamination
      const sim = similarity(text, w.text);
      if (sim >= NEAR_COPY) {
        const r = path.relative(root, p).split(path.sep).join('/');
        warnings.push(`${r} looks like a slightly edited copy of skill "${w.name}" (${Math.round(sim * 100)}% similar). If it is, arm A would not be skill-free; remove it from the fixture.`);
      }
    }
  });
  return warnings;
}

// Skills and instructions installed for the user (outside the project) load
// in BOTH arms, which would make arm A not skill-free. Find copies by name,
// content, near-identical content, or the text inside the user's own
// instruction files (CLAUDE.md, rules, their imports), so we can warn.
export function findGlobalCopies(skill, agent, home = os.homedir()) {
  const hits = [];
  const sources = withImports(userInstructionSeeds(agent, home), home, (p) => p);
  if (skill.kind === 'instructions') {
    const body = normalize(fs.readFileSync(skill.path, 'utf8'));
    if (!body) return hits;
    for (const s of sources) if (normalize(s.text).includes(body)) hits.push(s.path);
    return hits;
  }
  const dirs = agent === 'claude' ? [path.join(home, '.claude', 'skills')] : [path.join(home, '.agents', 'skills'), path.join(home, '.codex', 'skills')];
  const want = skillFingerprints(skill);
  for (const d of dirs) {
    let entries = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const dir = path.join(d, e.name);
      const file = path.join(dir, 'SKILL.md');
      if (!fs.existsSync(file)) continue;
      let name;
      try {
        name = readSkillName(dir);
      } catch {
        continue;
      }
      const text = fs.readFileSync(file, 'utf8');
      const hash = sha(text);
      if (want.some((w) => w.name === name || w.name === e.name || w.hash === hash || similarity(text, w.text) >= NEAR_COPY)) hits.push(dir);
    }
  }
  for (const s of sources) {
    const text = normalize(s.text);
    if (want.some((w) => w.body.length >= MIN_BODY_MATCH && text.includes(w.body))) hits.push(s.path);
  }
  return hits;
}
