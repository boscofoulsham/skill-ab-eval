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
//   Codex project instructions: AGENTS.md from project root down to cwd;
//     in each folder AGENTS.override.md wins over AGENTS.md ("at most one file
//     per directory"), and the combined size is capped by project_doc_max_bytes
//     (32 KiB). https://learn.chatgpt.com/docs/agent-configuration/agents-md.md
//   Claude Code legacy commands: .claude/commands/**/*.md are skills too;
//     Claude can invoke them on its own, and a/b.md is named /a:b.
//     https://code.claude.com/docs/en/skills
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

export const CODEX_OVERRIDE = 'AGENTS.override.md';
// Codex stops adding instruction files past this many bytes (default
// project_doc_max_bytes, same Codex AGENTS.md page).
export const CODEX_DOC_MAX_BYTES = 32 * 1024;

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
    // Codex reads AGENTS.override.md instead of AGENTS.md when both exist.
    if (agent === 'codex' && fs.existsSync(path.join(workdir, CODEX_OVERRIDE))) name = CODEX_OVERRIDE;
    const target = path.join(workdir, name);
    const body = fs.readFileSync(skill.path, 'utf8');
    if (fs.existsSync(target)) {
      // The fixture already has its own instructions: keep them and add ours
      // after, so arm B = arm A + the file under test.
      const existing = fs.readFileSync(target, 'utf8');
      // The fixture file's own trailing whitespace (usually one newline) is
      // swapped for a blank line before our block, and `tail` keeps it so
      // taking the block out puts it back exactly.
      const tail = existing.match(/\s*$/)[0];
      const installed = `${existing.slice(0, existing.length - tail.length)}\n\n${body}`;
      fs.writeFileSync(target, installed);
      undo.push({ unappend: target, original: existing, installed, block: `\n\n${body}`, tail });
      written.push(`${name} (appended)`);
    } else {
      fs.writeFileSync(target, body);
      undo.push({ uncreate: target, installed: body });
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
// agent). For an instructions file, only the block we added is taken out:
// the agent's own edits to that file stay, as they would in arm A. If the
// agent edited inside our block, it can't be separated cleanly; the file is
// then put back as the fixture had it and a note is returned.
// Returns a list of notes (empty when everything came out cleanly).
export function uninstallSkill(undo) {
  const notes = [];
  for (const step of undo) {
    if (step.remove) fs.rmSync(step.remove, { recursive: true, force: true });
    else if (step.unappend) {
      const now = readText(step.unappend);
      if (now === null) continue; // the agent deleted the file; same as it would in arm A
      if (now.startsWith(step.installed)) fs.writeFileSync(step.unappend, step.original + now.slice(step.installed.length));
      else if (now.includes(step.block)) {
        // A function replacement, so a `$` in the text is never a pattern.
        fs.writeFileSync(step.unappend, now.replace(step.block, () => step.tail ?? ''));
      }
      else {
        fs.writeFileSync(step.unappend, step.original);
        notes.push(`the agent edited the instructions skill-ab-eval added to ${path.basename(step.unappend)}, so the file was reset to the fixture's version before grading (the agent's other edits to it are lost)`);
      }
    } else if (step.uncreate) {
      const now = readText(step.uncreate);
      if (now === null) continue;
      if (now === step.installed) fs.rmSync(step.uncreate, { force: true });
      else if (now.includes(step.installed)) fs.writeFileSync(step.uncreate, now.replace(step.installed, ''));
      else {
        fs.rmSync(step.uncreate, { force: true });
        notes.push(`the agent edited the instructions skill-ab-eval added as ${path.basename(step.uncreate)}, so the file was removed before grading (the agent's other edits to it are lost)`);
      }
    } else if (step.restore) fs.writeFileSync(step.restore, step.content);
    else if (step.rmdirIfEmpty) {
      try {
        if (fs.readdirSync(step.rmdirIfEmpty).length === 0) fs.rmdirSync(step.rmdirIfEmpty);
      } catch {
        /* gone or not empty */
      }
    }
  }
  return notes;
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

// Calls visit(path, name) for every file under dir, following symlinks to
// files and folders (.claude/rules "supports symlinks"; a linked folder of
// rules loads too). With `within` (a fixture root), only links that
// copyFixture would copy are followed: a relative target inside the root.
// Folder links are followed once per branch, so a link loop can't run away.
function walkFiles(dir, visit, { within = null } = {}) {
  const root = within ? fs.realpathSync(within) : null;
  const followable = (p) => {
    try {
      const real = fs.realpathSync(p);
      if (!root) return real;
      if (path.isAbsolute(fs.readlinkSync(p))) return null;
      return real === root || real.startsWith(root + path.sep) ? real : null;
    } catch {
      return null; // dangling
    }
  };
  const walk = (d, depth, ancestors) => {
    if (depth > 12) return;
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) enter(p, fs.realpathSync(p), depth, ancestors);
      } else if (e.isFile()) visit(p, e.name);
      else if (e.isSymbolicLink()) {
        const real = followable(p);
        if (!real) continue;
        let st;
        try {
          st = fs.statSync(real);
        } catch {
          continue;
        }
        if (st.isFile()) visit(p, e.name);
        else if (st.isDirectory() && !SKIP_DIRS.has(e.name)) enter(p, real, depth, ancestors);
      }
    }
  };
  const enter = (p, real, depth, ancestors) => {
    if (ancestors.has(real)) return;
    walk(p, depth + 1, new Set([...ancestors, real]));
  };
  let real;
  try {
    real = fs.realpathSync(dir);
  } catch {
    return;
  }
  enter(dir, real, -1, new Set());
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

// Claude Code legacy commands: .claude/commands/**/*.md. Returns the command
// name (a/b.md -> "a:b") or null. https://code.claude.com/docs/en/skills
export function commandName(relParts) {
  if (!/\.md$/i.test(relParts[relParts.length - 1])) return null;
  for (let i = 0; i + 2 < relParts.length; i++) {
    if (relParts[i] === '.claude' && relParts[i + 1] === 'commands') {
      return relParts.slice(i + 2).join(':').replace(/\.md$/i, '');
    }
  }
  return null;
}

// Files that Claude Code (or Codex) loads as skills: every SKILL.md and every
// legacy command file. Each is { path, rel, label, name, text, body }.
function skillLikeFiles(root, { within = null } = {}) {
  const out = [];
  walkFiles(
    root,
    (p, fileName) => {
      const parts = path.relative(root, p).split(path.sep);
      let name = null;
      let kind;
      if (fileName === 'SKILL.md') {
        kind = 'skill';
        try {
          name = readSkillName(path.dirname(p));
        } catch {
          return;
        }
      } else {
        name = commandName(parts);
        if (name === null) return;
        kind = 'command';
      }
      const text = readText(p);
      if (text === null) return;
      out.push({ path: p, rel: parts.join('/'), kind, name, text, body: normalize(skillBody(text)) });
    },
    { within },
  );
  return out;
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
  walkFiles(
    root,
    (p, name) => {
      const parts = path.relative(root, p).split(path.sep);
      if (INSTRUCTION_NAMES.has(name)) seeds.push({ path: p, why: null });
      else if (isRulesFile(parts)) seeds.push({ path: p, why: 'a .claude/rules file' });
    },
    { within: root },
  );
  return seeds;
}

// The user-level config folders an agent reads. Claude Code: ~/.claude, or
// CLAUDE_CONFIG_DIR when set ("Override the configuration directory
// (default: ~/.claude)", https://code.claude.com/docs/en/env-vars). Codex:
// ~/.codex, or CODEX_HOME (https://learn.chatgpt.com/docs/agent-configuration/agents-md.md).
// Both the default and the override are checked, to be safe.
export function userConfigDirs(agent, home, env = {}) {
  const dirs = [path.join(home, agent === 'claude' ? '.claude' : '.codex')];
  const override = agent === 'claude' ? env.CLAUDE_CONFIG_DIR : env.CODEX_HOME;
  if (override && path.resolve(override) !== dirs[0]) dirs.push(path.resolve(override));
  return dirs;
}

// The user's own instruction files, which load in BOTH arms.
function userInstructionSeeds(agent, home, env = {}) {
  const seeds = [];
  for (const dir of userConfigDirs(agent, home, env)) {
    if (agent !== 'claude') {
      for (const f of ['AGENTS.md', CODEX_OVERRIDE]) if (fs.existsSync(path.join(dir, f))) seeds.push({ path: path.join(dir, f), why: null });
      continue;
    }
    const top = path.join(dir, 'CLAUDE.md');
    if (fs.existsSync(top)) seeds.push({ path: top, why: null });
    // ~/.claude/rules/ applies to every project (same docs page, "User-level rules").
    walkFiles(path.join(dir, 'rules'), (p) => {
      if (/\.md$/i.test(p)) seeds.push({ path: p, why: 'a user rules file' });
    });
  }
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

  const skillLike = skillLikeFiles(root, { within: root });
  const what = (f) => (f.kind === 'skill' ? 'skill' : `command "/${f.name}"`);

  if (skill.kind === 'instructions') {
    const body = normalize(fs.readFileSync(skill.path, 'utf8'));
    if (!body) return problems;
    const self = fs.realpathSync(skill.path);
    for (const s of sources) {
      if (s.real === self) problems.push(`${s.label} is the instructions file under test${where(s)}`);
      else if (normalize(s.text).includes(body)) problems.push(`${s.label} already contains the instructions under test${where(s)}`);
    }
    // The instructions pasted into a skill or command, which Claude can load on its own.
    if (body.length >= MIN_BODY_MATCH) {
      for (const f of skillLike) if (normalize(f.text).includes(body)) problems.push(`${f.rel} (a ${what(f)}) already contains the instructions under test`);
    }
    return problems;
  }
  const want = skillFingerprints(skill);
  for (const f of skillLike) {
    const hash = sha(f.text);
    for (const w of want) {
      if (f.name === w.name) problems.push(`${f.rel} is a ${f.kind} named "${w.name}"${f.kind === 'command' ? ' (Claude Code loads .claude/commands files as skills)' : ''}`);
      else if (hash === w.hash) problems.push(`${f.rel} has the same content as skill "${w.name}"`);
      else if (w.body.length >= MIN_BODY_MATCH && f.body.includes(w.body)) problems.push(`${f.rel} (a ${what(f)}) has the same instructions as skill "${w.name}" under another name`);
    }
  }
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

// Warnings for Codex + an instructions file: a fixture AGENTS.override.md
// (Codex reads it instead of AGENTS.md, so arm B adds to it), and a combined
// size past Codex's 32 KiB cap (the end of the instructions may be dropped).
export function codexInstructionWarnings(skill, fixtureDir, agent) {
  if (agent !== 'codex' || skill.kind !== 'instructions') return [];
  const warnings = [];
  const override = path.join(fixtureDir, CODEX_OVERRIDE);
  const hasOverride = fs.existsSync(override);
  if (hasOverride) {
    warnings.push(`the fixture has ${CODEX_OVERRIDE}, which Codex reads instead of AGENTS.md, so arm B adds the instructions to ${CODEX_OVERRIDE}.`);
  }
  const target = hasOverride ? override : path.join(fixtureDir, 'AGENTS.md');
  const existing = fs.existsSync(target) ? fs.statSync(target).size : 0;
  const total = existing + fs.statSync(skill.path).size + (existing ? 2 : 0);
  if (total > CODEX_DOC_MAX_BYTES) {
    warnings.push(`${path.basename(target)} in arm B would be ${total} bytes; Codex stops reading project instructions after ${CODEX_DOC_MAX_BYTES} bytes (project_doc_max_bytes), so part of the instructions may not load.`);
  }
  return warnings;
}

// Warnings (not refusals) for SKILL.md files in the fixture that look like a
// slightly edited copy of the skill under test under another name. Similarity
// is a heuristic, so this warns instead of stopping the run.
export function findNearCopies(skill, fixtureDir) {
  if (skill.kind === 'instructions') return [];
  const warnings = [];
  const root = fs.realpathSync(fixtureDir);
  const want = skillFingerprints(skill);
  for (const f of skillLikeFiles(root, { within: root })) {
    for (const w of want) {
      // Exact copies, same names and same bodies are refused by preflightContamination.
      if (sha(f.text) === w.hash || f.name === w.name || (w.body.length >= MIN_BODY_MATCH && f.body.includes(w.body))) continue;
      const sim = similarity(f.text, w.text);
      if (sim >= NEAR_COPY) {
        warnings.push(`${f.rel} looks like a slightly edited copy of skill "${w.name}" (${Math.round(sim * 100)}% similar). If it is, arm A would not be skill-free; remove it from the fixture.`);
      }
    }
  }
  return warnings;
}

// Skills and instructions installed for the user (outside the project) load
// in BOTH arms, which would make arm A not skill-free. Find copies by name,
// content, near-identical content, or the text inside the user's own
// instruction files (CLAUDE.md, rules, their imports), so we can warn.
export function findGlobalCopies(skill, agent, home = os.homedir(), env = {}) {
  const hits = [];
  const sources = withImports(userInstructionSeeds(agent, home, env), home, (p) => p);
  const configDirs = userConfigDirs(agent, home, env);
  // Skill folders (SKILL.md one level down) and, for Claude, command files.
  const skillDirs = agent === 'claude' ? configDirs.map((d) => path.join(d, 'skills')) : [path.join(home, '.agents', 'skills'), ...configDirs.map((d) => path.join(d, 'skills'))];
  const found = [];
  for (const d of skillDirs) {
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
      const text = readText(file);
      if (text !== null) found.push({ hit: dir, names: [name, e.name], text, body: normalize(skillBody(text)) });
    }
  }
  if (agent === 'claude') {
    for (const d of configDirs) {
      const cmdRoot = path.join(d, 'commands');
      walkFiles(cmdRoot, (p) => {
        const name = commandName(['.claude', 'commands', ...path.relative(cmdRoot, p).split(path.sep)]);
        const text = name === null ? null : readText(p);
        if (text !== null) found.push({ hit: p, names: [name], text, body: normalize(skillBody(text)) });
      });
    }
  }
  if (skill.kind === 'instructions') {
    const body = normalize(fs.readFileSync(skill.path, 'utf8'));
    if (!body) return hits;
    for (const s of sources) if (normalize(s.text).includes(body)) hits.push(s.path);
    if (body.length >= MIN_BODY_MATCH) for (const f of found) if (normalize(f.text).includes(body)) hits.push(f.hit);
    return hits;
  }
  const want = skillFingerprints(skill);
  for (const f of found) {
    const hash = sha(f.text);
    if (want.some((w) => f.names.includes(w.name) || w.hash === hash || (w.body.length >= MIN_BODY_MATCH && f.body.includes(w.body)) || similarity(f.text, w.text) >= NEAR_COPY)) hits.push(f.hit);
  }
  for (const s of sources) {
    const text = normalize(s.text);
    if (want.some((w) => w.body.length >= MIN_BODY_MATCH && text.includes(w.body))) hits.push(s.path);
  }
  return hits;
}
