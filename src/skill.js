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

// Install the skill into workdir for the given agent. Returns a list of what
// was written, for the report.
export function installSkill(skill, workdir, agent) {
  const written = [];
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
      written.push(`${name} (appended)`);
    } else {
      fs.writeFileSync(target, body);
      written.push(name);
    }
    return written;
  }
  const base = path.join(workdir, SKILL_DIRS[agent]);
  fs.mkdirSync(base, { recursive: true });
  for (const s of skill.skills) {
    const dest = path.join(base, s.name);
    if (fs.existsSync(dest)) throw new Error(`fixture already contains ${path.relative(workdir, dest)}; arm A would not be skill-free`);
    copyFixture(s.dir, dest);
    written.push(path.join(SKILL_DIRS[agent], s.name).split(path.sep).join('/'));
  }
  return written;
}

// Skills installed for the user (outside the project) load in BOTH arms,
// which would make arm A not skill-free. Find same-named copies so we can warn.
export function findGlobalCopies(skill, agent, home = os.homedir()) {
  if (skill.kind === 'instructions') return [];
  const dirs = agent === 'claude' ? [path.join(home, '.claude', 'skills')] : [path.join(home, '.agents', 'skills'), path.join(home, '.codex', 'skills')];
  const hits = [];
  for (const d of dirs) {
    for (const s of skill.skills) {
      const p = path.join(d, s.name);
      if (fs.existsSync(p)) hits.push(p);
    }
  }
  return hits;
}
