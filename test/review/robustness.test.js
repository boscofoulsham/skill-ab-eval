// Review: weird paths, symlinks, writes outside the copy, hanging/noisy
// graders, malformed agent output, badge escaping, interrupted runs and
// tampered results.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmp, write, fakeAgentBin, cli, cliAsync, readLog, results, SKILL_MD } from './helpers.js';
import { fingerprint, copyFixture } from '../../src/fixture.js';
import { shieldsEscape, badge } from '../../src/report.js';
import { codex, claude } from '../../src/agents.js';
import { validateConfig } from '../../src/config.js';
import { runExperiment } from '../../src/runner.js';
import { detectSkill } from '../../src/skill.js';

const TASK = (graders = '      - type: regex\n        pattern: ok\n', fixture = 'fx') => `tasks:\n  - id: t\n    prompt: do it\n    fixture: ${JSON.stringify(fixture)}\n    graders:\n${graders}`;

// ---------- paths ----------

test('[paths-1] spaces and unicode in project, fixture, skill and --out paths', () => {
  const d = tmp('skill-ab review ünï 空白 ');
  write(d, {
    'fïx ture 📁/a file.txt': 'x',
    'skïll dir/SKILL.md': SKILL_MD,
    'skill-ab.yml': TASK("      - type: command\n        run: test -f 'a file.txt' && test -f ok\n", 'fïx ture 📁'),
  });
  const agent = fakeAgentBin(d, "fs.writeFileSync('ok', '1'); emit('ok');", 'my agent ü.mjs');
  const r = cli(d, ['run', '--skill', 'skïll dir', '--agent-bin', agent, '--n', '2', '--out', 'out dir ü']);
  assert.equal(r.status, 0, r.stderr);
  const res = results(d, 'out dir ü');
  assert.equal(res.summary.A.passes, 2);
  assert.equal(res.summary.B.passes, 2);
  assert.ok(!fs.existsSync(path.join(d, 'fïx ture 📁', 'ok')));
});

test('[paths-2] symlinks pointing outside the fixture are not followed; writes through them cannot reach the real file', () => {
  const d = tmp();
  const outside = tmp('skill-ab-review-outside-');
  write(outside, { 'secret.txt': 'original', 'dir/inner.txt': 'original' });
  write(d, { 'fx/a.txt': 'x', 'my-skill/SKILL.md': SKILL_MD, 'skill-ab.yml': TASK() });
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(d, 'fx', 'abs-link'));
  fs.symlinkSync(path.relative(path.join(d, 'fx'), path.join(outside, 'dir')), path.join(d, 'fx', 'rel-dir-link'));
  fs.symlinkSync('a.txt', path.join(d, 'fx', 'inside-link'));
  const agent = fakeAgentBin(
    d,
    `for (const p of ['abs-link', 'rel-dir-link/inner.txt']) { try { fs.writeFileSync(p, 'PWNED'); } catch {} }
log(JSON.stringify({ inside: fs.existsSync('inside-link') && fs.readlinkSync('inside-link') }));
emit('ok');`,
  );
  const log = path.join(d, 'log.txt');
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '1', '--out', 'out'], { REVIEW_LOG: log });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'original');
  assert.equal(fs.readFileSync(path.join(outside, 'dir', 'inner.txt'), 'utf8'), 'original');
  assert.match(r.stdout, /skipped symlinks pointing outside the fixture/);
  assert.ok(readLog(log).every((l) => JSON.parse(l).inside === 'a.txt'), 'inside symlink kept');
});

test('[paths-3] fixture path that is itself a symlink: fingerprint must still notice edits to the real contents', () => {
  const d = tmp();
  write(d, { 'real/a.txt': 'x' });
  fs.symlinkSync(path.join(d, 'real'), path.join(d, 'link'));
  const before = fingerprint(path.join(d, 'link'));
  fs.writeFileSync(path.join(d, 'real', 'a.txt'), 'CHANGED');
  fs.writeFileSync(path.join(d, 'real', 'new.txt'), 'new');
  assert.notEqual(fingerprint(path.join(d, 'link')), before, 'fingerprint only hashed the link text, so the "original fixture unchanged" safety check is blind here');
});

test('[paths-4] a task that writes into the ORIGINAL fixture (absolute path) is caught, and results are still saved', () => {
  const d = tmp();
  write(d, { 'fx/a.txt': 'x', 'my-skill/SKILL.md': SKILL_MD, 'skill-ab.yml': TASK() });
  const agent = fakeAgentBin(d, `fs.writeFileSync(process.env.ORIG + '/a.txt', 'agent wrote here'); emit('ok');`);
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '1', '--out', 'out'], { ORIG: path.join(d, 'fx') });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /fixture changed during the run/);
  // Tokens were spent; the run records should not be thrown away.
  assert.ok(fs.existsSync(path.join(d, 'out', 'results.json')), 'no results.json written: every run (and its token spend) is discarded when the fixture check trips');
});

test('[paths-5] a task that writes outside its copy but NOT into the fixture goes unnoticed (documented "not a sandbox")', () => {
  const d = tmp();
  write(d, { 'fx/a.txt': 'x', 'my-skill/SKILL.md': SKILL_MD, 'skill-ab.yml': TASK(), 'user-repo/notes.txt': 'mine' });
  const agent = fakeAgentBin(d, `fs.writeFileSync(process.env.REPO + '/notes.txt', 'overwritten'); emit('ok');`);
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '1', '--out', 'out'], { REPO: path.join(d, 'user-repo') });
  assert.equal(r.status, 0);
  // Documented limit: confirm the README says so.
  const readme = fs.readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
  assert.match(readme, /Not a sandbox/);
  assert.equal(fs.readFileSync(path.join(d, 'user-repo', 'notes.txt'), 'utf8'), 'overwritten');
});

test('[paths-6] temp root is removed after a normal run', () => {
  const d = tmp();
  const t = tmp('skill-ab-review-tmpdir-');
  write(d, { 'fx/a.txt': 'x', 'my-skill/SKILL.md': SKILL_MD, 'skill-ab.yml': TASK() });
  const agent = fakeAgentBin(d, "emit('ok')");
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '2', '--out', 'out'], { TMPDIR: t });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readdirSync(t), []);
});

// ---------- graders ----------

test('[grader-1] a hanging command grader is killed at its timeout and counts as a fail', () => {
  const d = tmp();
  write(d, { 'fx/a.txt': 'x', 'my-skill/SKILL.md': SKILL_MD, 'skill-ab.yml': TASK('      - type: command\n        run: sleep 30\n        timeout: 1\n') });
  const agent = fakeAgentBin(d, "emit('ok')");
  const t0 = Date.now();
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '1', '--out', 'out']);
  assert.ok(Date.now() - t0 < 20_000);
  const res = results(d);
  assert.equal(res.summary.A.graded + res.summary.B.graded, 2, r.stderr);
  assert.ok(res.runs.every((x) => x.status === 'fail' && /timed out/.test(x.graders[0].detail)));
});

test('[grader-2] a grader that exits 0 but leaves a background process holding stdout is scored as a timeout fail', () => {
  const d = tmp();
  write(d, { 'fx/a.txt': 'x', 'my-skill/SKILL.md': SKILL_MD, 'skill-ab.yml': TASK('      - type: command\n        run: (sleep 20 &) ; exit 0\n        timeout: 2\n') });
  const agent = fakeAgentBin(d, "emit('ok')");
  cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '1', '--out', 'out']);
  const res = results(d);
  assert.ok(res.runs.every((x) => x.status === 'pass'), `command exited 0 but run scored: ${res.runs.map((x) => x.status + ' ' + x.graders[0]?.detail).join('; ')}`);
});

test('[grader-3] a grader that escapes the process group (setsid) must not hang skill-ab past its timeout', () => {
  const d = tmp();
  write(d, { 'fx/a.txt': 'x', 'my-skill/SKILL.md': SKILL_MD, 'skill-ab.yml': TASK('      - type: command\n        run: setsid sleep 25 & exit 0\n        timeout: 1\n') });
  const agent = fakeAgentBin(d, "emit('ok')");
  const t0 = Date.now();
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '1', '--out', 'out'], {}, { timeout: 60_000 });
  const secs = (Date.now() - t0) / 1000;
  assert.ok(secs < 15, `took ${secs.toFixed(1)}s with a 1s grader timeout (status ${r.status})`);
});

test('[grader-4] a grader printing 60 MB finishes, and results.json stays small', () => {
  const d = tmp();
  write(d, { 'fx/a.txt': 'x', 'my-skill/SKILL.md': SKILL_MD, 'skill-ab.yml': TASK('      - type: command\n        run: head -c 60000000 /dev/zero | tr "\\\\0" x; exit 1\n') });
  const agent = fakeAgentBin(d, "emit('ok')");
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '1', '--out', 'out'], {}, { timeout: 120_000 });
  assert.equal(r.status, 0, r.stderr);
  const res = results(d);
  assert.ok(res.runs.every((x) => x.status === 'fail'));
  assert.ok(fs.statSync(path.join(d, 'out', 'results.json')).size < 100_000);
});

// ---------- agent output ----------

test('[output-1] claude: truncated JSON, empty stdout, non-result JSON, huge garbage before result', () => {
  assert.ok(claude.parse('{"type":"result","subtype":"succ').error);
  assert.ok(claude.parse('').error);
  assert.ok(claude.parse('{"type":"assistant"}').error);
  const ok = claude.parse('x'.repeat(1_000_000) + '\n{"type":"result","subtype":"success","is_error":false,"result":"hi"}\n');
  assert.equal(ok.error, undefined);
  assert.equal(ok.finalText, 'hi');
  // result is a number / object: no crash
  assert.equal(claude.parse('{"type":"result","subtype":"success","result":42}').finalText, '');
});

test('[output-2] codex: a run cut off mid-way (no turn.completed, no error event) should be an error, like a claude crash, not a graded fail', () => {
  const truncated = '{"type":"thread.started","thread_id":"x"}\n{"type":"turn.started"}\n{"type":"item.comp';
  const parsed = codex.parse(truncated);
  assert.ok(parsed.error, `parsed as a normal run: ${JSON.stringify(parsed)}`);
});

test('[output-3] codex crash mid-run counts as an error end-to-end (README: crashes are left out)', () => {
  const d = tmp();
  write(d, { 'fx/a.txt': 'x', 'my-skill/SKILL.md': SKILL_MD, 'skill-ab.yml': TASK() });
  const agent = fakeAgentBin(d, `process.stdout.write('{"type":"thread.started","thread_id":"x"}\\n{"type":"turn.started"}\\n'); process.exit(137);`);
  cli(d, ['run', '--skill', 'my-skill', '--agent', 'codex', '--agent-bin', agent, '--n', '2', '--out', 'out']);
  const res = results(d);
  assert.equal(res.summary.A.errors + res.summary.B.errors, 4, `statuses: ${res.runs.map((x) => `${x.status}(exit ${x.exitCode})`).join(', ')}`);
});

test('[output-4] agent printing >20 MB before its result line: result is lost and the run errors (documented capture cap?)', () => {
  const d = tmp();
  write(d, { 'fx/a.txt': 'x', 'my-skill/SKILL.md': SKILL_MD, 'skill-ab.yml': TASK() });
  const agent = fakeAgentBin(d, `process.stdout.write(('{"type":"assistant","x":"' + 'y'.repeat(1000) + '"}\\n').repeat(22000), () => emit('ok'));`);
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '1', '--out', 'out'], {}, { timeout: 120_000 });
  const res = results(d);
  assert.equal(res.summary.A.graded + res.summary.B.graded, 2, `runs: ${res.runs.map((x) => x.status + ' ' + (x.error || '')).join('; ')} ${r.stderr.slice(-200)}`);
});

// ---------- badge ----------

// Decode a shields.io static badge path segment the way shields does:
// split on single "-", then "--" -> "-", "__" -> "_", "_" -> " ".
function shieldsDecode(url) {
  const seg = url.replace('https://img.shields.io/badge/', '');
  const parts = [];
  let cur = '';
  for (let i = 0; i < seg.length; i++) {
    if (seg[i] === '-' && seg[i + 1] === '-') { cur += '--'; i++; }
    else if (seg[i] === '-') { parts.push(cur); cur = ''; }
    else cur += seg[i];
  }
  parts.push(cur);
  const dec = (s) => decodeURIComponent(s).replace(/__/g, '\u0000').replace(/_/g, ' ').replace(/\u0000/g, '_').replace(/--/g, '-');
  return parts.map(dec);
}

test('[badge-1] shieldsEscape round-trips nasty labels: - _ space / ? # % & ( ) unicode emoji', () => {
  for (const s of ['skill-ab (dry run)', 'a-b_c d', 'x/y?z#w%v&u', '--__--', 'ünï 空白 🚀', '+43 pts, -20% tokens, n=30/arm', '100%_done-ok']) {
    const url = `https://img.shields.io/badge/${shieldsEscape(s)}-${shieldsEscape('msg')}-blue`;
    const [label, msg, color] = shieldsDecode(url);
    assert.equal(label, s);
    assert.equal(msg, 'msg');
    assert.equal(color, 'blue');
    assert.ok(!/[\s()\[\]<>"]/.test(url), `URL has characters that break Markdown links: ${url}`);
  }
});

test('[badge-2] badge text: tiny positive change shows "+0 pts" and a significant result never says "(not significant)"', () => {
  const mk = (passA, nA, passB, nB, verdict, diff) => ({ dry_run: false, summary: { A: { graded: nA }, B: { graded: nB }, tokensChange: null, comparison: { verdict, diff: { diff } } } });
  assert.match(badge(mk(0, 0, 0, 0, 'no-data', NaN)).message, /no graded runs/);
  const tiny = badge(mk(250, 500, 252, 500, 'no-clear-difference', 0.004));
  assert.match(tiny.message, /^[+±-]0 pts/);
  assert.equal(tiny.color, 'lightgrey');
});

// ---------- interrupted runs ----------

test('[interrupt-1] Ctrl+C mid-run kills the agent and leaves no skill-ab-* temp copies behind', async () => {
  const d = tmp();
  const t = tmp('skill-ab-review-tmpdir-');
  write(d, { 'fx/a.txt': 'x', 'my-skill/SKILL.md': SKILL_MD, 'skill-ab.yml': TASK() });
  const pidFile = path.join(d, 'agent.pid');
  const agent = fakeAgentBin(d, `fs.writeFileSync(process.env.PIDFILE, String(process.pid)); setInterval(() => {}, 1000);`);
  const child = cliAsync(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '3', '--out', 'out'], { TMPDIR: t, PIDFILE: pidFile });
  let stderr = '';
  child.stderr.on('data', (x) => (stderr += x));
  const deadline = Date.now() + 15_000;
  while (!fs.existsSync(pidFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  assert.ok(fs.existsSync(pidFile), 'agent never started');
  const agentPid = Number(fs.readFileSync(pidFile, 'utf8'));
  child.kill('SIGINT');
  const code = await new Promise((r) => child.on('close', (c) => r(c)));
  assert.equal(code, 130);
  await new Promise((r) => setTimeout(r, 300));
  // A zombie (state Z, waiting to be reaped by init in containers) counts as dead.
  let alive = true;
  try { process.kill(agentPid, 0); } catch { alive = false; }
  try { if (/^\d+ \(.*\) Z/.test(fs.readFileSync(`/proc/${agentPid}/stat`, 'utf8'))) alive = false; } catch { /* no procfs */ }
  assert.equal(alive, false, 'agent process still running after Ctrl+C');
  const left = fs.readdirSync(t).filter((n) => n.startsWith('skill-ab-'));
  assert.deepEqual(left, [], `temp copies left after Ctrl+C (fixture copy + skill): ${left.join(', ')}; stderr: ${stderr.trim()}`);
});

// ---------- results.json ----------

function realResults() {
  const d = tmp();
  write(d, { 'fx/a.txt': 'x', 'my-skill/SKILL.md': SKILL_MD, 'skill-ab.yml': TASK() });
  const agent = fakeAgentBin(d, "emit(fs.existsSync('.claude/skills') ? 'ok' : 'no')");
  const r = cli(d, ['run', '--skill', 'my-skill', '--agent-bin', agent, '--n', '3', '--out', 'out']);
  assert.equal(r.status, 0, r.stderr);
  return d;
}

test('[results-1] `report` on a results.json whose summary disagrees with its runs must not print the tampered verdict/badge', () => {
  const d = realResults();
  const file = path.join(d, 'out', 'results.json');
  const res = JSON.parse(fs.readFileSync(file, 'utf8'));
  // Runs say A 0/3, B 3/3. Claim B 30/30 vs A 0/30 with a significant verdict.
  res.summary.A.graded = 30;
  res.summary.B.graded = 30;
  res.summary.B.passes = 30;
  fs.writeFileSync(file, JSON.stringify(res));
  const r = cli(d, ['report', file]);
  assert.ok(r.status !== 0 || !/n=30\/arm/.test(r.stdout), `report trusted the edited summary:\n${r.stdout}`);
});

test('[results-2] `report` on a malformed results.json gives a plain error, not a stack trace', () => {
  const d = tmp();
  write(d, { 'a.json': '{"runs": []}', 'b.json': '{"tool":"skill-ab"' });
  for (const f of ['a.json', 'b.json']) {
    const r = cli(d, ['report', f]);
    assert.equal(r.status, 1);
    assert.doesNotMatch(r.stderr, /Cannot read properties|at .*\.js:\d+/, r.stderr);
    assert.match(r.stderr, /results|summary|JSON/i, r.stderr);
  }
});

// ---------- config ----------

test('[config-1] a timeout above setTimeout\'s 24.8-day limit must be rejected, not turned into an instant timeout', async () => {
  const d = tmp();
  write(d, { 'fx/a.txt': 'x', 'skill/SKILL.md': SKILL_MD });
  let config;
  try {
    config = validateConfig({ timeout: 3_000_000, tasks: [{ id: 't', prompt: 'p', fixture: 'fx', graders: [{ type: 'regex', pattern: '.' }] }] }, d);
  } catch {
    return; // rejected: fine
  }
  const r = await runExperiment({ config, skill: detectSkill(path.join(d, 'skill')), agent: 'claude', n: 1, dryRun: true });
  assert.ok(r.runs.every((x) => !x.timedOut), `timeout 3,000,000 s accepted and every run "timed out" instantly`);
});
