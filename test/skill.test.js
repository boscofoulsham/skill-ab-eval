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
  assert.deepEqual(installSkill(s, w1, 'claude').written, ['.claude/skills/careful-coder']);
  assert.equal(fs.readFileSync(path.join(w1, '.claude/skills/careful-coder/SKILL.md'), 'utf8'), SKILL);
  assert.ok(fs.existsSync(path.join(w1, '.claude/skills/careful-coder/ref/notes.md')));
  const w2 = tmp();
  assert.deepEqual(installSkill(s, w2, 'codex').written, ['.agents/skills/careful-coder']);
  assert.ok(fs.existsSync(path.join(w2, '.agents/skills/careful-coder/SKILL.md')));
});

test('installs an instructions file under the agent native name, appending to an existing one', () => {
  const src = write(tmp(), { 'AGENTS.md': 'Use tabs.' });
  const s = detectSkill(path.join(src, 'AGENTS.md'));
  const w = tmp();
  installSkill(s, w, 'claude');
  assert.equal(fs.readFileSync(path.join(w, 'CLAUDE.md'), 'utf8'), 'Use tabs.');
  const w2 = write(tmp(), { 'AGENTS.md': 'Project rules.\n' });
  assert.deepEqual(installSkill(s, w2, 'codex').written, ['AGENTS.md (appended)']);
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
  assert.deepEqual(installSkill(s, w, 'claude').written, ['AGENTS.md (appended)']);
  assert.equal(fs.existsSync(path.join(w, 'CLAUDE.md')), false);
  const w2 = write(tmp(), { 'AGENTS.md': 'Project rules.', 'CLAUDE.md': 'Claude rules.' });
  assert.deepEqual(installSkill(s, w2, 'claude').written, ['CLAUDE.md (appended)']);
});

test('preflight: finds the skill in a fixture by name, by content, or as instructions text', async () => {
  const { preflightContamination, uninstallSkill } = await import('../src/skill.js');
  const src = write(tmp(), { 'sk/SKILL.md': SKILL, 'rules/CLAUDE.md': 'Always run the tests.\n' });
  const sk = detectSkill(path.join(src, 'sk'));
  const clean = write(tmp(), { 'a.txt': 'x', '.claude/skills/other/SKILL.md': '---\nname: other\n---\nhi' });
  assert.deepEqual(preflightContamination(sk, clean), []);
  const byName = write(tmp(), { 'pkg/.claude/skills/whatever/SKILL.md': '---\nname: careful-coder\n---\ndifferent body' });
  assert.match(preflightContamination(sk, byName)[0], /pkg\/.claude\/skills\/whatever\/SKILL.md is a skill named "careful-coder"/);
  const byHash = write(tmp(), { '.agents/skills/renamed/SKILL.md': SKILL.replace(/\n/g, '\r\n') });
  // same content (line endings aside) but the name: field still says careful-coder
  assert.equal(preflightContamination(sk, byHash).length, 1);
  const sameBodyOtherName = write(tmp(), { 'x/SKILL.md': SKILL.replace('name: careful-coder', 'name: zzz') });
  // Same instructions under another name: arm A has the skill's text as a skill (review round 3, L4).
  assert.match(preflightContamination(sk, sameBodyOtherName)[0], /x\/SKILL.md \(a skill\) has the same instructions as skill "careful-coder" under another name/);
  const otherBody = write(tmp(), { 'x/SKILL.md': '---\nname: zzz\n---\nWrite docs for every exported function.\n' });
  assert.deepEqual(preflightContamination(sk, otherBody), []); // different body, different name: fine
  const ignored = write(tmp(), { 'node_modules/p/SKILL.md': SKILL });
  assert.deepEqual(preflightContamination(sk, ignored), []);
  const instr = detectSkill(path.join(src, 'rules', 'CLAUDE.md'));
  const hasText = write(tmp(), { 'AGENTS.md': '# Project\n\nAlways   run the\ntests.\n\nMore.' });
  assert.match(preflightContamination(instr, hasText)[0], /AGENTS.md already contains the instructions under test/);
  assert.deepEqual(preflightContamination(instr, write(tmp(), { 'CLAUDE.md': 'Other rules.' })), []);
  assert.equal(typeof uninstallSkill, 'function');
});

test('uninstall puts arm B back exactly as arm A had it', async () => {
  const { uninstallSkill } = await import('../src/skill.js');
  const { fingerprint } = await import('../src/fixture.js');
  const src = write(tmp(), { 'sk/SKILL.md': SKILL, 'rules.md': 'Use tabs.' });
  for (const [skillPath, files] of [
    [path.join(src, 'sk'), { 'a.txt': 'x' }],
    [path.join(src, 'sk'), { 'a.txt': 'x', '.claude/settings.json': '{}' }],
    [path.join(src, 'rules.md'), { 'a.txt': 'x' }],
    [path.join(src, 'rules.md'), { 'CLAUDE.md': 'Mine.\n' }],
  ]) {
    const w = write(tmp(), files);
    const before = fingerprint(w);
    const res = installSkill(detectSkill(skillPath), w, 'claude');
    assert.notEqual(fingerprint(w), before);
    uninstallSkill(res.undo);
    assert.equal(fingerprint(w), before, JSON.stringify(files));
  }
});

test('preflight: legacy .claude/commands files count as skills (name a/b.md -> a:b), and unrelated commands are fine', async () => {
  const { preflightContamination, commandName } = await import('../src/skill.js');
  assert.equal(commandName(['.claude', 'commands', 'deploy.md']), 'deploy');
  assert.equal(commandName(['pkg', '.claude', 'commands', 'frontend', 'component.md']), 'frontend:component');
  assert.equal(commandName(['.claude', 'commands', 'notes.txt']), null);
  assert.equal(commandName(['.claude', 'rules', 'x.md']), null);
  const sk = detectSkill(write(tmp(), { 'sk/SKILL.md': SKILL }) + '/sk');
  const byName = write(tmp(), { '.claude/commands/careful-coder.md': '---\ndescription: x\n---\nSomething else entirely.\n' });
  assert.match(preflightContamination(sk, byName)[0], /\.claude\/commands\/careful-coder\.md is a command named "careful-coder"/);
  const byBody = write(tmp(), { '.claude/commands/team/tests.md': 'Before anything else: Always run the tests.\n' });
  assert.match(preflightContamination(sk, byBody)[0], /command "\/team:tests"\) has the same instructions/);
  const unrelated = write(tmp(), { '.claude/commands/deploy.md': '---\ndescription: Deploy\n---\nRun the deploy script.\n' });
  assert.deepEqual(preflightContamination(sk, unrelated), []);
  // An instructions file pasted into a command is caught too.
  const instr = detectSkill(write(tmp(), { 'CLAUDE.md': 'Read the tests before changing code.\n' }) + '/CLAUDE.md');
  const inCmd = write(tmp(), { '.claude/commands/x.md': 'Read the tests before changing code.\n' });
  assert.match(preflightContamination(instr, inCmd)[0], /\.claude\/commands\/x\.md \(a command "\/x"\) already contains the instructions under test/);
});

test('preflight: rules in a symlinked folder inside the fixture are found; links outside it and link loops are not followed', async () => {
  const { preflightContamination } = await import('../src/skill.js');
  const instr = detectSkill(write(tmp(), { 'CLAUDE.md': 'Read the tests before changing code.\n' }) + '/CLAUDE.md');
  const fx = write(tmp(), { 'team-rules/careful.md': 'Read the tests before changing code.\n', '.claude/rules/own.md': 'x' });
  fs.symlinkSync('../../team-rules', path.join(fx, '.claude/rules/team'));
  fs.symlinkSync('..', path.join(fx, '.claude/rules/loop')); // .claude/rules/loop -> .claude
  assert.match(preflightContamination(instr, fx).join('\n'), /\.claude\/rules\/team\/careful\.md already contains the instructions under test/);
  // The same folder linked from outside the fixture: copyFixture skips that link, so it isn't arm A's.
  const outside = write(tmp(), { 'careful.md': 'Read the tests before changing code.\n' });
  const fx2 = write(tmp(), { 'a.txt': 'x' });
  fs.mkdirSync(path.join(fx2, '.claude/rules'), { recursive: true });
  fs.symlinkSync(outside, path.join(fx2, '.claude/rules/ext'));
  assert.deepEqual(preflightContamination(instr, fx2), []);
});

test('user-level checks cover ~/.claude/commands, CLAUDE_CONFIG_DIR and CODEX_HOME', () => {
  const s = detectSkill(write(tmp(), { 'sk/SKILL.md': SKILL }) + '/sk');
  const home = write(tmp(), { '.claude/commands/careful-coder.md': 'x', '.claude/commands/misc/other.md': 'Always run the tests.' });
  assert.deepEqual(findGlobalCopies(s, 'claude', home).sort(), [path.join(home, '.claude/commands/careful-coder.md'), path.join(home, '.claude/commands/misc/other.md')].sort());
  const cfg = write(tmp(), { 'skills/renamed/SKILL.md': SKILL.replace('careful-coder', 'renamed'), 'CLAUDE.md': 'x' });
  assert.deepEqual(findGlobalCopies(s, 'claude', tmp(), { CLAUDE_CONFIG_DIR: cfg }), [path.join(cfg, 'skills/renamed')]);
  const codexHome = write(tmp(), { 'AGENTS.md': '# me\n\nAlways run the tests.\n' });
  assert.deepEqual(findGlobalCopies(s, 'codex', tmp(), { CODEX_HOME: codexHome }), [path.join(codexHome, 'AGENTS.md')]);
});

test('codex + instructions: a fixture AGENTS.override.md gets the instructions (Codex reads it instead of AGENTS.md), with a warning', async () => {
  const { codexInstructionWarnings, CODEX_DOC_MAX_BYTES } = await import('../src/skill.js');
  const instr = detectSkill(write(tmp(), { 'AGENTS.md': 'Read the tests first.\n' }) + '/AGENTS.md');
  const fx = write(tmp(), { 'AGENTS.override.md': '# Local\n', 'AGENTS.md': '# Shared\n' });
  assert.match(codexInstructionWarnings(instr, fx, 'codex')[0], /AGENTS\.override\.md, which Codex reads instead of AGENTS\.md/);
  assert.deepEqual(codexInstructionWarnings(instr, fx, 'claude'), []);
  const w = write(tmp(), { 'AGENTS.override.md': '# Local\n', 'AGENTS.md': '# Shared\n' });
  assert.deepEqual(installSkill(instr, w, 'codex').written, ['AGENTS.override.md (appended)']);
  assert.match(fs.readFileSync(path.join(w, 'AGENTS.override.md'), 'utf8'), /Read the tests first/);
  assert.equal(fs.readFileSync(path.join(w, 'AGENTS.md'), 'utf8'), '# Shared\n');
  const big = write(tmp(), { 'AGENTS.md': 'x'.repeat(CODEX_DOC_MAX_BYTES) });
  assert.match(codexInstructionWarnings(instr, big, 'codex')[0], /Codex stops reading project instructions after 32768 bytes/);
});

test('uninstall takes out only the block skill-ab added; the agent\'s own edits to the file stay, as in arm A', async () => {
  const { uninstallSkill } = await import('../src/skill.js');
  const instr = detectSkill(write(tmp(), { 'CLAUDE.md': '# careful\n\nRead the tests first.\n' }) + '/CLAUDE.md');
  // Appended to an existing file; the agent appends and prepends.
  const w = write(tmp(), { 'CLAUDE.md': '# Project\n' });
  const res = installSkill(instr, w, 'claude');
  const f = path.join(w, 'CLAUDE.md');
  fs.appendFileSync(f, '\nDONE\n');
  assert.deepEqual(uninstallSkill(res.undo), []);
  assert.equal(fs.readFileSync(f, 'utf8'), '# Project\n\nDONE\n'); // what arm A ends with
  // Created by skill-ab; the agent appends.
  const w2 = tmp();
  const res2 = installSkill(instr, w2, 'claude');
  fs.appendFileSync(path.join(w2, 'CLAUDE.md'), '\nDONE\n');
  assert.deepEqual(uninstallSkill(res2.undo), []);
  assert.equal(fs.readFileSync(path.join(w2, 'CLAUDE.md'), 'utf8'), '\nDONE\n');
  // Untouched: removed again.
  const w3 = tmp();
  uninstallSkill(installSkill(instr, w3, 'claude').undo);
  assert.equal(fs.existsSync(path.join(w3, 'CLAUDE.md')), false);
  // The agent edited inside the added block: reset, with a note.
  const w4 = write(tmp(), { 'CLAUDE.md': '# Project\n' });
  const res4 = installSkill(instr, w4, 'claude');
  fs.writeFileSync(path.join(w4, 'CLAUDE.md'), fs.readFileSync(path.join(w4, 'CLAUDE.md'), 'utf8').replace('Read the tests first.', 'Read the tests.'));
  assert.match(uninstallSkill(res4.undo)[0], /reset to the fixture's version/);
  assert.equal(fs.readFileSync(path.join(w4, 'CLAUDE.md'), 'utf8'), '# Project\n');
});
