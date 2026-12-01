import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { detectSkill, installSkill, findGlobalCopies, readSkillName } from '../src/skill.js';
import { tmp, write } from './helpers.js';

const SKILL = '---\nname: careful-coder\ndescription: Read the tests before editing.\n---\n\nAlways run the tests.\n';

test('detects a single skill folder and uses the frontmatter name', () => {
  const d = write(tmp(), { 'my skill/SKILL.md': SKILL, 'my skill/scripts/check.sh': 'echo ok' });
  const s = detectSkill(path.join(d, 'my skill'));
  assert.equal(s.kind, 'skill');
  assert.deepEqual(s.names, ['careful-coder']);
});

test('falls back to folder name; tolerates BOM and CRLF', () => {
  const d = write(tmp(), { 'a/SKILL.md': '﻿---\r\ndescription: x\r\n---\r\nbody', 'b/SKILL.md': '﻿---\r\nname: "quoted-name"\r\n---\r\n' });
  assert.equal(readSkillName(path.join(d, 'a')), 'a');
  assert.equal(readSkillName(path.join(d, 'b')), 'quoted-name');
});

test('detects a folder of skills', () => {
  const d = write(tmp(), { 'skills/one/SKILL.md': '---\nname: one\n---\n', 'skills/two/SKILL.md': '---\nname: two\n---\n', 'skills/README.md': 'x' });
  const s = detectSkill(path.join(d, 'skills'));
  assert.equal(s.kind, 'skills');
  assert.deepEqual(s.names, ['one', 'two']);
});

test('rejects duplicate and unsafe skill names', () => {
  const d = write(tmp(), { 's/one/SKILL.md': '---\nname: same\n---\n', 's/two/SKILL.md': '---\nname: same\n---\n', 'u/SKILL.md': '---\nname: ../../escape\n---\n' });
  assert.throws(() => detectSkill(path.join(d, 's')), /both named "same"/);
  assert.throws(() => detectSkill(path.join(d, 'u')), /not a safe folder name/);
});

test('detects instruction files (file or folder holding one)', () => {
  const d = write(tmp(), { 'CLAUDE.md': '# rules', 'repo/AGENTS.md': '# rules', 'notes.txt': 'x' });
  assert.equal(detectSkill(path.join(d, 'CLAUDE.md')).kind, 'instructions');
  assert.equal(detectSkill(path.join(d, 'repo')).path, path.join(d, 'repo', 'AGENTS.md'));
  assert.throws(() => detectSkill(path.join(d, 'notes.txt')), /Markdown/);
  assert.throws(() => detectSkill(path.join(d, 'missing')), /not found/);
  assert.throws(() => detectSkill(write(tmp(), { 'x.txt': '' })), /no SKILL.md/);
});

test('installs a skill where each agent looks for it', () => {
  const src = write(tmp(), { 'sk/SKILL.md': SKILL, 'sk/ref/notes.md': 'n' });
  const s = detectSkill(path.join(src, 'sk'));
  const w1 = tmp();
  assert.deepEqual(installSkill(s, w1, 'claude'), ['.claude/skills/careful-coder']);
  assert.equal(fs.readFileSync(path.join(w1, '.claude/skills/careful-coder/SKILL.md'), 'utf8'), SKILL);
  assert.ok(fs.existsSync(path.join(w1, '.claude/skills/careful-coder/ref/notes.md')));
  const w2 = tmp();
  assert.deepEqual(installSkill(s, w2, 'codex'), ['.agents/skills/careful-coder']);
  assert.ok(fs.existsSync(path.join(w2, '.agents/skills/careful-coder/SKILL.md')));
});

test('installs an instructions file under the agent native name, appending to an existing one', () => {
  const src = write(tmp(), { 'AGENTS.md': 'Use tabs.' });
  const s = detectSkill(path.join(src, 'AGENTS.md'));
  const w = tmp();
  installSkill(s, w, 'claude');
  assert.equal(fs.readFileSync(path.join(w, 'CLAUDE.md'), 'utf8'), 'Use tabs.');
  const w2 = write(tmp(), { 'AGENTS.md': 'Project rules.\n' });
  assert.deepEqual(installSkill(s, w2, 'codex'), ['AGENTS.md (appended)']);
  assert.equal(fs.readFileSync(path.join(w2, 'AGENTS.md'), 'utf8'), 'Project rules.\n\nUse tabs.');
});

test('refuses if the fixture already ships the same skill (arm A would not be skill-free)', () => {
  const src = write(tmp(), { 'sk/SKILL.md': SKILL });
  const w = write(tmp(), { '.claude/skills/careful-coder/SKILL.md': 'old' });
  assert.throws(() => installSkill(detectSkill(path.join(src, 'sk')), w, 'claude'), /arm A would not be skill-free/);
});

test('finds user-level copies that would leak into arm A', () => {
  const home = write(tmp(), { '.claude/skills/careful-coder/SKILL.md': 'x', '.agents/skills/careful-coder/SKILL.md': 'x' });
  const src = write(tmp(), { 'sk/SKILL.md': SKILL });
  const s = detectSkill(path.join(src, 'sk'));
  assert.deepEqual(findGlobalCopies(s, 'claude', home), [path.join(home, '.claude/skills/careful-coder')]);
  assert.deepEqual(findGlobalCopies(s, 'codex', home), [path.join(home, '.agents/skills/careful-coder')]);
  assert.deepEqual(findGlobalCopies(s, 'claude', tmp()), []);
});

test('claude + fixture that relies on AGENTS.md: instructions are appended there, not hidden behind a new CLAUDE.md', () => {
  const src = write(tmp(), { 'rules.md': 'Use tabs.' });
  const s = detectSkill(path.join(src, 'rules.md'));
  const w = write(tmp(), { 'AGENTS.md': 'Project rules.' });
  assert.deepEqual(installSkill(s, w, 'claude'), ['AGENTS.md (appended)']);
  assert.equal(fs.existsSync(path.join(w, 'CLAUDE.md')), false);
  const w2 = write(tmp(), { 'AGENTS.md': 'Project rules.', 'CLAUDE.md': 'Claude rules.' });
  assert.deepEqual(installSkill(s, w2, 'claude'), ['CLAUDE.md (appended)']);
});
