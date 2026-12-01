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
  const text = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8').replace(/^﻿/, '');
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
  }
}

function skillFingerprints(skill) {
  return skill.skills.map((s) => ({ name: s.name, hash: sha(fs.readFileSync(path.join(s.dir, 'SKILL.md'), 'utf8')) }));
}

const INSTRUCTION_NAMES = new Set(['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'AGENTS.override.md']);

// Before any agent run: make sure the fixture doesn't already contain what
// we're testing. If it does, arm A isn't "without the skill" and the whole
// comparison is meaningless, so refuse instead of spending tokens.
// Returns a list of problems (empty = fine).
export function preflightContamination(skill, fixtureDir) {
  const problems = [];
  const root = fs.realpathSync(fixtureDir);
  const rel = (p) => path.relative(root, p).split(path.sep).join('/');
  if (skill.kind === 'instructions') {
    const body = normalize(fs.readFileSync(skill.path, 'utf8'));
    if (!body) return problems;
    walkFiles(root, (p, name) => {
      if (!INSTRUCTION_NAMES.has(name)) return;
      if (fs.realpathSync(p) === fs.realpathSync(skill.path)) {
        problems.push(`${rel(p)} is the instructions file under test`);
      } else if (normalize(fs.readFileSync(p, 'utf8')).includes(body)) {
        problems.push(`${rel(p)} already contains the instructions under test`);
      }
    });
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
  return problems;
}

// Skills installed for the user (outside the project) load in BOTH arms,
// which would make arm A not skill-free. Find copies by frontmatter name or
// content so we can warn.
export function findGlobalCopies(skill, agent, home = os.homedir()) {
  if (skill.kind === 'instructions') {
    const files = agent === 'claude' ? [path.join(home, '.claude', 'CLAUDE.md')] : [path.join(home, '.codex', 'AGENTS.md'), path.join(home, '.codex', 'AGENTS.override.md')];
    const body = normalize(fs.readFileSync(skill.path, 'utf8'));
    return files.filter((f) => body && fs.existsSync(f) && normalize(fs.readFileSync(f, 'utf8')).includes(body));
  }
  const dirs = agent === 'claude' ? [path.join(home, '.claude', 'skills')] : [path.join(home, '.agents', 'skills'), path.join(home, '.codex', 'skills')];
  const want = skillFingerprints(skill);
  const hits = [];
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
      const hash = sha(fs.readFileSync(file, 'utf8'));
      if (want.some((w) => w.name === name || w.name === e.name || w.hash === hash)) hits.push(dir);
    }
  }
  return hits;
}
